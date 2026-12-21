import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'

import { inspectTrainingDataset, selectPersonalizationDataset, trainingPersonaContext, readTrainingDatasetHistory, type TrainingDatasetInspection, type SelectedPersonalizationDataset, type TrainingDatasetHistory } from './training-dataset.js'
import { extractVerifiedToolLoopTrajectories, readVerifiedToolLoopTrajectories } from './environment-training-bank.js'
import { harvestVerifiedCodingTrajectories, readVerifiedCodingTrajectories } from './coding-training-bank.js'
import { loadDecisionRules } from './identity.js'
import {
  DEFAULT_MAX_RUN_COST_USD,
  DEFAULT_MONTHLY_BUDGET_USD,
  readMonthlyTrainingSpend,
  requestTrainingApproval,
  resolveTrainingTrustDecision,
  runServerlessLoraConsolidation,
} from './lora-training-orchestrator.js'
import { loadProfileS3Config } from './s3-upload.js'
import { readSleepRuntimeState } from './sleep-runtime.js'
import { DEFAULT_TRAINING_MODEL } from './model-defaults.js'
import { loadBackendConfig } from './llm-backend.js'
import { invalidateModelCache, loadModelRegistry, type ModelDefinition } from './model-resolver.js'
import { ROOT } from './paths.js'
import {
  getPersonaLoraLifecycleState,
  type PersonaLoraLifecycleState,
} from './persona-lora-lifecycle.js'
import { loadRunpodConfig } from './runpod-config.js'
import { storageClient } from './storage-client.js'
import {
  readTrainingDataSettings,
  readProfileTrainingConfig,
  updateProfileTrainingConfig,
} from './training-config.js'
import {
  trainingLaunchConfigForProfile, launchTrainingJob, waitForTrainingJob,
  validateTrainingLaunchConfig,
  type TrainingLaunchConfig,
  type TrainingLaunchRequest,
  type TrainingMethod,
  type TrainingTarget,
} from './training-launch.js'
import {
  listTrainingProcesses,
  listUnconfirmedTrainingCleanup,
  readTrainingHistoryForUser,
  type TrackedTrainingProcess,
} from './training-process.js'
import { isTrainingTarget, type CognitiveMode, type TrainingCleanupReceipt } from './training-schema.js'
import {
  MIN_LOCAL_TRAINING_CUDA0_FREE_MIB,
  defaultQueryCuda0FreeVramMiB,
  unloadLoadedLlamaCppModelsForLocalTraining,
  waitForLlamaCppCuda0Release,
  warmLlamaCppModelAfterLocalTraining,
  type Cuda0FreeVramQuery,
  type FetchLike,
} from './providers/llama-cpp-training.js'
export {
  MIN_LOCAL_TRAINING_CUDA0_FREE_MIB,
  unloadLoadedLlamaCppModelsForLocalTraining,
  waitForLlamaCppCuda0Release,
  warmLlamaCppModelAfterLocalTraining,
  type Cuda0FreeVramQuery,
  type FetchLike,
}

export interface AutomaticTrainingConfig {
  version: 1
  enabled: boolean
  method: TrainingMethod
  trainingTarget: TrainingTarget
  minimumTrainableSamples: number
  minimumNewSamples: number
  cooldownHours: number
  maxRuntimeMinutes: number
  baseModel: string
  baseModelRevision?: string
  loadIn4bit: boolean
  ggufFile?: string
  ggufPacked?: boolean
  offloadEmbedding?: boolean
  localFilesOnly?: boolean
  modeFilter?: CognitiveMode
  autoActivateInSleep: boolean
  epochs: number
  maxSamples: number | null
  useRollingWindow: boolean
  recentDays: number
  olderSamples: number
  loraRank: number
  loraAlpha: number
  learningRate: number
  batchSize: number
  gradientAccumulationSteps: number
  maxSequenceLength: number
  quantization: string
  runpodTemplateId: string
  runpodGpuType: string
  enableS3Upload: boolean
  monthlyBudgetUsd?: number
  maxRunCostUsd?: number
  updatedAt?: string
}

export interface AutomaticTrainingReadiness {
  eligible: boolean
  blockers: string[]
  trainableSamples: number
  newSamplesSinceLastRun: number
  lastCompletedAt: string | null
  cooldownEndsAt: string | null
  runningProcess: TrackedTrainingProcess | null
  remoteCredentialsConfigured: boolean
}

export interface AutomaticTrainingRun {
  startTime: string
  endTime?: string
  status: 'completed' | 'failed' | 'cancelled' | 'incomplete'
}

export interface AutomaticTrainingStatus {
  config: AutomaticTrainingConfig
  readiness: AutomaticTrainingReadiness
  dataset: TrainingDatasetInspection['stats']
  personaLifecycle?: PersonaLoraLifecycleState
  integration: {
    owner: 'sleep-workflow'
    triggerInstalled: true
    message: string
  }
}

export const DEFAULT_AUTOMATIC_TRAINING_CONFIG: AutomaticTrainingConfig = {
  version: 1,
  enabled: false,
  method: 'local-lora',
  trainingTarget: 'llama-cpp',
  minimumTrainableSamples: 250,
  minimumNewSamples: 50,
  cooldownHours: 168,
  maxRuntimeMinutes: 180,
  baseModel: DEFAULT_TRAINING_MODEL,
  loadIn4bit: true,
  autoActivateInSleep: false,
  epochs: 1,
  maxSamples: 3000,
  useRollingWindow: false,
  recentDays: 30,
  olderSamples: 3000,
  loraRank: 16,
  loraAlpha: 32,
  learningRate: 0.0001,
  batchSize: 1,
  gradientAccumulationSteps: 16,
  maxSequenceLength: 2048,
  quantization: 'Q4_K_M',
  runpodTemplateId: 'metahuman-runpod-trainer',
  runpodGpuType: 'NVIDIA H100 PCIe',
  enableS3Upload: false,
  monthlyBudgetUsd: DEFAULT_MONTHLY_BUDGET_USD,
  maxRunCostUsd: DEFAULT_MAX_RUN_COST_USD,
}

function requireInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${field} must be an integer from ${minimum} to ${maximum}`)
  }
  return value as number
}

function requireString(value: unknown, field: string, maximumLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximumLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${field} must be a non-empty string no longer than ${maximumLength} characters`)
  }
  return value.trim()
}

function trainingConfigFromAutomatic(
  candidate: AutomaticTrainingConfig | Record<string, unknown>,
): TrainingLaunchConfig {
  const raw = candidate as Record<string, unknown>
  const ggufFile = raw.ggufFile ?? raw.gguf_file
  const ggufPacked = raw.ggufPacked ?? raw.gguf_packed
  const offloadEmbedding = raw.offloadEmbedding ?? raw.offload_embedding
  const localFilesOnly = raw.localFilesOnly ?? raw.local_files_only
  const trainingConfig = {
    base_model: candidate.baseModel,
    ...(candidate.baseModelRevision !== undefined ? { base_model_revision: candidate.baseModelRevision } : {}),
    num_train_epochs: candidate.epochs,
    max_samples: candidate.maxSamples,
    monthly_training: candidate.useRollingWindow,
    days_recent: candidate.recentDays,
    old_samples: candidate.olderSamples,
    lora_rank: candidate.loraRank,
    lora_alpha: candidate.loraAlpha,
    learning_rate: candidate.learningRate,
    per_device_train_batch_size: candidate.batchSize,
    gradient_accumulation_steps: candidate.gradientAccumulationSteps,
    max_seq_length: candidate.maxSequenceLength,
    quantization: candidate.quantization,
    skipGguf: false,
    ...(candidate.loadIn4bit !== undefined ? { load_in_4bit: candidate.loadIn4bit } : {}),
    ...(candidate.modeFilter !== undefined ? { mode_filter: candidate.modeFilter } : {}),
    ...(ggufFile !== undefined ? { gguf_file: ggufFile } : {}),
    ...(ggufPacked !== undefined ? { gguf_packed: ggufPacked } : {}),
    ...(offloadEmbedding !== undefined ? { offload_embedding: offloadEmbedding } : {}),
    ...(localFilesOnly !== undefined ? { local_files_only: localFilesOnly } : {}),
  } as TrainingLaunchConfig
  const error = validateTrainingLaunchConfig(trainingConfig)
  if (error) throw new Error(error)
  return trainingConfig
}

function automaticDefaultsForProfile(username: string): AutomaticTrainingConfig {
  const launchConfig = trainingLaunchConfigForProfile(username)
  const target = readProfileTrainingConfig(username).trainingTarget
  const runpod = loadRunpodConfig(username)
  return {
    ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
    ...(isTrainingTarget(target) ? { trainingTarget: target } : {}),
    baseModel: launchConfig.base_model,
    ...(launchConfig.base_model_revision ? { baseModelRevision: launchConfig.base_model_revision } : {}),
    loadIn4bit: launchConfig.load_in_4bit ?? DEFAULT_AUTOMATIC_TRAINING_CONFIG.loadIn4bit,
    ...(launchConfig.gguf_file !== undefined ? { ggufFile: launchConfig.gguf_file } : {}),
    ...(launchConfig.gguf_packed !== undefined ? { ggufPacked: launchConfig.gguf_packed } : {}),
    ...(launchConfig.offload_embedding !== undefined ? { offloadEmbedding: launchConfig.offload_embedding } : {}),
    ...(launchConfig.local_files_only !== undefined ? { localFilesOnly: launchConfig.local_files_only } : {}),
    ...(launchConfig.mode_filter ? { modeFilter: launchConfig.mode_filter } : {}),
    epochs: launchConfig.num_train_epochs,
    maxSamples: launchConfig.max_samples,
    useRollingWindow: launchConfig.monthly_training ?? false,
    recentDays: launchConfig.days_recent ?? DEFAULT_AUTOMATIC_TRAINING_CONFIG.recentDays,
    olderSamples: launchConfig.old_samples ?? DEFAULT_AUTOMATIC_TRAINING_CONFIG.olderSamples,
    loraRank: launchConfig.lora_rank,
    loraAlpha: launchConfig.lora_alpha,
    learningRate: launchConfig.learning_rate,
    batchSize: launchConfig.per_device_train_batch_size,
    gradientAccumulationSteps: launchConfig.gradient_accumulation_steps,
    maxSequenceLength: launchConfig.max_seq_length,
    quantization: launchConfig.quantization,
    runpodTemplateId: runpod.templateId ?? DEFAULT_AUTOMATIC_TRAINING_CONFIG.runpodTemplateId,
    runpodGpuType: runpod.gpuType ?? DEFAULT_AUTOMATIC_TRAINING_CONFIG.runpodGpuType,
  }
}

export function parseAutomaticTrainingConfig(
  value: unknown,
  defaults: AutomaticTrainingConfig = DEFAULT_AUTOMATIC_TRAINING_CONFIG,
): AutomaticTrainingConfig {
  if (value === undefined) return { ...defaults }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('automatic training configuration must be an object')
  }
  const inputRecord = value as Record<string, unknown>
  for (const key of Object.getOwnPropertyNames(inputRecord)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`automatic training configuration contains disallowed key: ${key}`)
    }
  }

  const candidate: Record<string, unknown> = {
    ...defaults,
    ...inputRecord,
  }
  if (candidate.version !== 1) throw new Error('automatic training configuration version must be 1')
  if (typeof candidate.enabled !== 'boolean') throw new Error('enabled must be a boolean')
  if (candidate.method !== 'local-lora' && candidate.method !== 'remote-lora' && candidate.method !== 'fine-tune') {
    throw new Error('method must be local-lora, remote-lora, or fine-tune')
  }
  if (!isTrainingTarget(candidate.trainingTarget)) {
    throw new Error('trainingTarget must be llama-cpp or ollama')
  }
  const method = candidate.method as TrainingMethod
  const trainingTarget = candidate.trainingTarget as TrainingTarget
  if (method === 'fine-tune' && inputRecord.loadIn4bit === undefined) {
    candidate.loadIn4bit = false
  }
  if (typeof candidate.loadIn4bit !== 'boolean') {
    throw new Error('loadIn4bit must be a boolean')
  }
  if (method === 'fine-tune' && candidate.loadIn4bit === true) {
    throw new Error('Full fine-tuning requires unquantized training weights')
  }
  if (typeof candidate.autoActivateInSleep !== 'boolean') {
    throw new Error('autoActivateInSleep must be a boolean')
  }
  const trainingConfig = trainingConfigFromAutomatic(candidate)
  if (method !== 'fine-tune' && (trainingConfig.lora_rank < 1 || trainingConfig.lora_alpha < 1)) {
    throw new Error('LoRA training requires loraRank and loraAlpha to be at least 1')
  }
  if (typeof candidate.useRollingWindow !== 'boolean') throw new Error('useRollingWindow must be a boolean')
  if (typeof candidate.enableS3Upload !== 'boolean') throw new Error('enableS3Upload must be a boolean')
  if (candidate.updatedAt !== undefined && (
    typeof candidate.updatedAt !== 'string'
    || !Number.isFinite(Date.parse(candidate.updatedAt))
  )) {
    throw new Error('updatedAt must be an ISO timestamp')
  }

  return {
    version: 1,
    enabled: candidate.enabled,
    method,
    trainingTarget,
    minimumTrainableSamples: requireInteger(candidate.minimumTrainableSamples, 'minimumTrainableSamples', 1, 1_000_000),
    minimumNewSamples: requireInteger(candidate.minimumNewSamples, 'minimumNewSamples', 1, 1_000_000),
    cooldownHours: requireInteger(candidate.cooldownHours, 'cooldownHours', 1, 8760),
    maxRuntimeMinutes: requireInteger(candidate.maxRuntimeMinutes, 'maxRuntimeMinutes', 1, 720),
    baseModel: trainingConfig.base_model,
    ...(trainingConfig.base_model_revision !== undefined ? { baseModelRevision: trainingConfig.base_model_revision } : {}),
    loadIn4bit: candidate.loadIn4bit,
    ...(trainingConfig.gguf_file !== undefined ? { ggufFile: trainingConfig.gguf_file } : {}),
    ...(trainingConfig.gguf_packed !== undefined ? { ggufPacked: trainingConfig.gguf_packed } : {}),
    ...(trainingConfig.offload_embedding !== undefined ? { offloadEmbedding: trainingConfig.offload_embedding } : {}),
    ...(trainingConfig.local_files_only !== undefined ? { localFilesOnly: trainingConfig.local_files_only } : {}),
    ...(trainingConfig.mode_filter !== undefined ? { modeFilter: trainingConfig.mode_filter } : {}),
    autoActivateInSleep: candidate.autoActivateInSleep,
    epochs: trainingConfig.num_train_epochs,
    maxSamples: trainingConfig.max_samples,
    useRollingWindow: candidate.useRollingWindow,
    recentDays: requireInteger(candidate.recentDays, 'recentDays', 1, 36_500),
    olderSamples: requireInteger(candidate.olderSamples, 'olderSamples', 0, 1_000_000),
    loraRank: trainingConfig.lora_rank,
    loraAlpha: trainingConfig.lora_alpha,
    learningRate: trainingConfig.learning_rate,
    batchSize: trainingConfig.per_device_train_batch_size,
    gradientAccumulationSteps: trainingConfig.gradient_accumulation_steps,
    maxSequenceLength: trainingConfig.max_seq_length,
    quantization: trainingConfig.quantization,
    runpodTemplateId: requireString(candidate.runpodTemplateId, 'runpodTemplateId', 300),
    runpodGpuType: requireString(candidate.runpodGpuType, 'runpodGpuType', 300),
    enableS3Upload: candidate.enableS3Upload,
    monthlyBudgetUsd: typeof candidate.monthlyBudgetUsd === 'number' && Number.isFinite(candidate.monthlyBudgetUsd) && candidate.monthlyBudgetUsd >= 0 && candidate.monthlyBudgetUsd <= 500
      ? candidate.monthlyBudgetUsd
      : DEFAULT_MONTHLY_BUDGET_USD,
    maxRunCostUsd: typeof candidate.maxRunCostUsd === 'number' && Number.isFinite(candidate.maxRunCostUsd) && candidate.maxRunCostUsd >= 0.05 && candidate.maxRunCostUsd <= 50
      ? candidate.maxRunCostUsd
      : DEFAULT_MAX_RUN_COST_USD,
    ...(candidate.updatedAt ? { updatedAt: candidate.updatedAt } : {}),
  }
}

function readAutomaticTrainingConfig(username: string): AutomaticTrainingConfig {
  return parseAutomaticTrainingConfig(
    readProfileTrainingConfig(username).automatic,
    automaticDefaultsForProfile(username),
  )
}

export function saveAutomaticTrainingConfig(
  username: string,
  value: unknown,
  now = new Date(),
): AutomaticTrainingConfig {
  const parsed = parseAutomaticTrainingConfig(value, automaticDefaultsForProfile(username))
  const config = { ...parsed, updatedAt: now.toISOString() }
  updateProfileTrainingConfig(username, { automatic: config })
  return config
}

function parseTimestampMs(value: string | undefined): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function runTimestamp(run: AutomaticTrainingRun): { iso: string; ms: number } | null {
  const endMs = parseTimestampMs(run.endTime)
  if (endMs !== null && run.endTime) return { iso: run.endTime, ms: endMs }
  const startMs = parseTimestampMs(run.startTime)
  if (startMs !== null) return { iso: run.startTime, ms: startMs }
  return null
}

export function evaluateAutomaticTrainingReadiness(
  config: AutomaticTrainingConfig,
  selection: { train: ReadonlyArray<{ id: string }>; evaluation: ReadonlyArray<{ id: string }> },
  runs: AutomaticTrainingRun[],
  runningProcesses: TrackedTrainingProcess[],
  remoteCredentialsConfigured: boolean,
  now = Date.now(),
  history: TrainingDatasetHistory = { assignments: {}, completedSampleIds: [] },
  unconfirmedCleanup: TrainingCleanupReceipt[] = [],
): AutomaticTrainingReadiness {
  const ordered = runs
    .map(run => ({ run, timestamp: runTimestamp(run) }))
    .filter((entry): entry is { run: AutomaticTrainingRun; timestamp: { iso: string; ms: number } } => entry.timestamp !== null)
    .sort((a, b) => b.timestamp.ms - a.timestamp.ms)
  const lastCompleted = ordered.find(entry => entry.run.status === 'completed')
  const lastCompletedAt = lastCompleted?.timestamp.iso ?? null
  const previousSamples = new Set(history.completedSampleIds)
  const newSamplesSinceLastRun = selection.train.filter(row => !previousSamples.has(row.id)).length
  // Failed attempts also consume the cooldown; unavailable infrastructure must not cause nightly retry storms.
  const lastAttempt = ordered[0]
  const cooldownEndMs = lastAttempt ? lastAttempt.timestamp.ms + config.cooldownHours * 3_600_000 : null
  const cooldownEndsAt = cooldownEndMs !== null && Number.isFinite(cooldownEndMs)
    ? new Date(cooldownEndMs).toISOString()
    : null
  const runningProcess = runningProcesses[0] ?? null
  const blockers: string[] = []
  if (!config.enabled) blockers.push('Automatic training is disabled')
  if (runningProcess) blockers.push(runningProcess.name + ' is already running')
  if (unconfirmedCleanup.length > 0) {
    blockers.push('Resolve unconfirmed RunPod cleanup in Training History before another launch')
  }
  if (selection.train.length < config.minimumTrainableSamples) blockers.push('Need ' + (config.minimumTrainableSamples - selection.train.length) + ' more eligible training samples')
  if (!selection.evaluation.length) blockers.push('An independent evaluation group is required')
  if (newSamplesSinceLastRun < config.minimumNewSamples) blockers.push('Need ' + (config.minimumNewSamples - newSamplesSinceLastRun) + ' more new samples')
  if (cooldownEndsAt && Number.isFinite(now) && now < Date.parse(cooldownEndsAt)) blockers.push('Cooldown remains active until ' + cooldownEndsAt)
  if (config.method !== 'local-lora' && !remoteCredentialsConfigured) blockers.push('Complete RunPod credentials are required for the selected method')
  return { eligible: blockers.length === 0, blockers, trainableSamples: selection.train.length,
    newSamplesSinceLastRun, lastCompletedAt, cooldownEndsAt, runningProcess, remoteCredentialsConfigured }
}

export function automaticTrainingLaunchRequest(
  username: string,
  config = readAutomaticTrainingConfig(username),
): TrainingLaunchRequest {
  const savedRunpod = loadRunpodConfig(username)
  const runpodConfig = config.method !== 'local-lora' && savedRunpod.apiKey
    ? {
        apiKey: savedRunpod.apiKey,
        templateId: config.runpodTemplateId,
        gpuType: config.runpodGpuType,
      }
    : undefined
  return {
    method: config.method,
    trainingTarget: config.trainingTarget,
    ...(runpodConfig ? { runpodConfig } : {}),
    trainingConfig: trainingConfigFromAutomatic(config),
    advancedSettings: {
      enablePreprocessing: false, // Sleep already completed the canonical refinement stages.
      enableS3Upload: config.enableS3Upload,
    },
  }
}

function automaticTrainingRuntimeInputs(username: string, cutoff = Date.now()) {
  const config = readAutomaticTrainingConfig(username)
  const inspection = inspectTrainingDataset(username, cutoff)
  const settings = readTrainingDataSettings(username)
  const history = readTrainingDatasetHistory(username)
  const selection = selectPersonalizationDataset(inspection, settings, {
    maxSamples: config.maxSamples, recentDays: config.useRollingWindow ? config.recentDays : undefined,
    olderSamples: config.useRollingWindow ? config.olderSamples : undefined,
    ...(config.modeFilter !== undefined ? { modeFilter: config.modeFilter } : {}),
    personaContexts: {
      'human-continuation': trainingPersonaContext(username, settings, 'human-continuation'),
      'assistant-continuation': trainingPersonaContext(username, settings, 'assistant-continuation'),
    }, history,
  })
  return {
    config,
    inspection,
    selection,
    history,
    runs: readTrainingHistoryForUser(username),
    runningProcesses: listTrainingProcesses(),
    remoteCredentialsConfigured: Boolean(loadRunpodConfig(username).apiKey),
    unconfirmedCleanup: listUnconfirmedTrainingCleanup(username),
  }
}

export function getAutomaticTrainingStatus(username: string, cutoff = Date.now()): AutomaticTrainingStatus {
  const input = automaticTrainingRuntimeInputs(username, cutoff)
  const readiness = evaluateAutomaticTrainingReadiness(
    input.config,
    input.selection,
    input.runs,
    input.runningProcesses,
    input.remoteCredentialsConfigured,
    cutoff,
    input.history,
    input.unconfirmedCleanup,
  )
  return {
    config: input.config,
    dataset: input.inspection.stats,
    readiness,
    personaLifecycle: getPersonaLoraLifecycleState(username, {
      cognitiveMode: input.config.modeFilter ?? 'environment',
      trainableSamples: readiness.trainableSamples,
    }),
    integration: { owner: 'sleep-workflow', triggerInstalled: true,
      message: 'Sleep runs one bounded training job after successful Organizer and Curator stages. New activity cancels the job. Candidates require review before activation.' },
  }
}

const execFileAsync = promisify(execFile)
const LLAMA_CPP_USER_SERVICE = 'llama-cpp.service'
const RUN_LABEL_PATTERN = /^\d{4}-\d{2}-\d{2}T[0-9TZ-]+$/

export type SystemctlRunner = (args: string[]) => Promise<{ stdout: string; exitCode: number }>

export interface PromoteSleepPersonaLoraDependencies {
  modelsIniPath?: string
  systemctl?: SystemctlRunner
  now?: () => number
}

export type SleepPersonaLoraPromotionResult =
  | { trained: true; runLabel: string; activation: 'quality-gate-rejected' }
  | { trained: true; runLabel: string; activation: 'activated'; personaPromptInjection: false }

async function defaultSystemctlRunner(args: string[]): Promise<{ stdout: string; exitCode: number }> {
  try {
    const { stdout } = await execFileAsync('systemctl', args, { timeout: 30_000 })
    return { stdout: stdout.trim(), exitCode: 0 }
  } catch (error) {
    const err = error as { stdout?: unknown; code?: unknown }
    return {
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      exitCode: typeof err.code === 'number' ? err.code : 1,
    }
  }
}

function normalizePosixPath(value: string): string {
  return path.resolve(value).replace(/\\/g, '/')
}

function isProfilePersonaAdapterPath(
  candidatePath: string,
  profileAdaptersRoots: readonly string[],
  previousPersonaLoraPath?: string,
): boolean {
  const normalized = normalizePosixPath(candidatePath)
  if (previousPersonaLoraPath && normalized === normalizePosixPath(previousPersonaLoraPath)) {
    return true
  }
  if (!normalized.endsWith('/adapter.gguf')) return false
  return profileAdaptersRoots.some(root => normalized.startsWith(`${normalizePosixPath(root)}/`))
}

function updateLlamaCppModelsIniSlot(options: {
  modelsIniPath: string
  llamaModelName: string
  nextAdapterPath: string | null
  replacePaths?: readonly string[]
  profilePersonaRoots?: readonly string[]
}): boolean {
  const { modelsIniPath, llamaModelName, nextAdapterPath, replacePaths = [], profilePersonaRoots = [] } = options
  if (!fs.existsSync(modelsIniPath)) return false
  const original = fs.readFileSync(modelsIniPath, 'utf8')
  const lineEnding = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(/\r?\n/)

  let sectionStart = -1
  let sectionEnd = lines.length
  for (let index = 0; index < lines.length; index++) {
    const headerMatch = lines[index]!.match(/^\s*\[([^\]]+)\]\s*$/)
    if (!headerMatch) continue
    if (sectionStart !== -1) {
      sectionEnd = index
      break
    }
    if (headerMatch[1]!.trim() === llamaModelName) {
      sectionStart = index
    }
  }

  if (sectionStart === -1) {
    // Fallback: locate section by alias = <llamaModelName>
    let currentHeader = -1
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!
      if (/^\s*\[([^\]]+)\]\s*$/.test(line)) {
        if (sectionStart !== -1) {
          sectionEnd = index
          break
        }
        currentHeader = index
        continue
      }
      const aliasMatch = line.match(/^\s*alias\s*=\s*(.+?)\s*$/)
      if (currentHeader !== -1 && aliasMatch && aliasMatch[1] === llamaModelName) {
        sectionStart = currentHeader
      }
    }
  }

  if (sectionStart === -1) return false

  let loraLineIndex = -1
  let modelLineIndex = -1
  for (let index = sectionStart + 1; index < sectionEnd; index++) {
    const line = lines[index]!
    if (/^\s*lora-scaled\s*=/.test(line)) {
      loraLineIndex = index
    } else if (/^\s*model\s*=/.test(line)) {
      modelLineIndex = index
    }
  }

  const normalizedReplace = new Set(replacePaths.filter(Boolean).map(normalizePosixPath))
  const normalizedNewPath = nextAdapterPath ? normalizePosixPath(nextAdapterPath) : null
  const newEntry = nextAdapterPath ? `${nextAdapterPath}:0` : null

  if (loraLineIndex !== -1) {
    const currentValue = lines[loraLineIndex]!.replace(/^\s*lora-scaled\s*=\s*/, '')
    const kept = currentValue
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean)
      .filter(entry => {
        const entryPath = entry.replace(/:[^:]+$/, '').trim()
        if (!entryPath) return false
        const normalizedEntry = normalizePosixPath(entryPath)
        if (normalizedNewPath && normalizedEntry === normalizedNewPath) return false
        if (normalizedReplace.has(normalizedEntry)) return false
        if (profilePersonaRoots.length > 0 && isProfilePersonaAdapterPath(entryPath, profilePersonaRoots)) return false
        return true
      })
    if (newEntry) kept.push(newEntry)
    if (kept.length > 0) {
      lines[loraLineIndex] = `lora-scaled = ${kept.join(',')}`
    } else {
      lines.splice(loraLineIndex, 1)
    }
  } else if (newEntry) {
    const insertAt = modelLineIndex !== -1 ? modelLineIndex + 1 : sectionEnd
    lines.splice(insertAt, 0, `lora-scaled = ${newEntry}`)
  }

  const updated = lines.join(lineEnding)
  if (updated === original) return false
  const tempPath = `${modelsIniPath}.tmp.${process.pid}.${Date.now()}`
  try {
    fs.writeFileSync(tempPath, updated, 'utf8')
    fs.renameSync(tempPath, modelsIniPath)
  } catch (error) {
    try { fs.unlinkSync(tempPath) } catch {}
    throw error
  }
  return true
}

function updateLlamaCppModelsIni(
  modelsIniPath: string,
  llamaModelName: string,
  adapterGgufPath: string,
  profileAdaptersRoots: readonly string[],
): boolean {
  return updateLlamaCppModelsIniSlot({
    modelsIniPath,
    llamaModelName,
    nextAdapterPath: adapterGgufPath,
    profilePersonaRoots: profileAdaptersRoots,
  })
}

function llamaPersonaModelId(model: string, endpoint: string, adapterPath: string): string {
  return `llama-cpp-lora.${createHash('sha256').update(JSON.stringify([model, endpoint, adapterPath])).digest('hex').slice(0, 16)}`
}

function mapCandidateBaseModelToLlamaPreset(candidateBaseModel: string | undefined): string | undefined {
  if (!candidateBaseModel) return undefined
  const lower = candidateBaseModel.trim().toLowerCase()
  if (lower.includes('qwen4-35b-a3b')) return 'qwen4-35b-a3b'
  if (lower.includes('qwen3.5-9b')) return 'qwen3.5:9b'
  if (lower.includes('qwen3.5-0.8b')) return 'environment-0.8b-base'
  return undefined
}

function resolveBaseLlamaModel(
  registry: ReturnType<typeof loadModelRegistry>,
  candidateBaseModel?: string,
): { modelName: string; endpoint: string; definition?: ModelDefinition } {
  const mappedPreset = mapCandidateBaseModelToLlamaPreset(candidateBaseModel)
  if (mappedPreset) {
    const exactBaseDef = Object.values(registry.models).find(
      def => def.provider === 'llama-cpp'
        && def.model === mappedPreset
        && !(def.adapters?.length || (Array.isArray(def.options?.lora) && def.options.lora.length > 0)),
    ) ?? Object.values(registry.models).find(
      def => def.provider === 'llama-cpp' && def.model === mappedPreset,
    )
    if (exactBaseDef) {
      let backendEndpoint = 'http://127.0.0.1:8080'
      try {
        const backend = loadBackendConfig()
        if (backend.llamaCpp.endpoint) backendEndpoint = backend.llamaCpp.endpoint
      } catch {}
      const endpoint = typeof exactBaseDef.options?.endpoint === 'string' && exactBaseDef.options.endpoint.trim()
        ? exactBaseDef.options.endpoint.trim()
        : backendEndpoint
      return { modelName: exactBaseDef.model, endpoint, definition: exactBaseDef }
    }
  }
  const candidates: Array<string | null | undefined> = [
    registry.defaults.persona,
    registry.cognitiveModeMappings?.dual?.persona,
    registry.cognitiveModeMappings?.environment?.persona,
  ]
  let selectedDef: ModelDefinition | undefined
  for (const id of candidates) {
    if (typeof id !== 'string') continue
    const def = registry.models[id]
    if (def?.provider === 'llama-cpp') {
      selectedDef = def
      break
    }
  }
  if (!selectedDef) {
    selectedDef = Object.values(registry.models).find(
      def => def.provider === 'llama-cpp' && def.roles.includes('persona'),
    )
  }
  let backendEndpoint = 'http://127.0.0.1:8080'
  let backendModel = 'qwen3.5:9b'
  try {
    const backend = loadBackendConfig()
    if (backend.llamaCpp.endpoint) backendEndpoint = backend.llamaCpp.endpoint
    if (backend.llamaCpp.model) backendModel = backend.llamaCpp.model
  } catch {
    // Allow hermetic environments without etc/llm-backend.json to rely on profile registry.
  }
  const modelName = selectedDef?.model || backendModel
  const endpoint = typeof selectedDef?.options?.endpoint === 'string' && selectedDef.options.endpoint.trim()
    ? selectedDef.options.endpoint.trim()
    : backendEndpoint
  return { modelName, endpoint, definition: selectedDef }
}

/**
 * Automatically graduate a Sleep-trained llama.cpp Persona LoRA candidate that passed
 * the independent held-out loss quality gate: writes an accepted Sleep review receipt,
 * registers the adapter in models.ini (reloading llama-cpp.service only if active),
 * updates profile etc/models.json (preserving co-loaded tool-loop specialists), and
 * disables Stage 1/2 persona prompt injection (`includePersonaSummary: false`).
 */
export async function promoteSleepPersonaLoraCandidate(
  username: string,
  runLabel: string,
  dependencies: PromoteSleepPersonaLoraDependencies = {},
): Promise<SleepPersonaLoraPromotionResult> {
  if (!RUN_LABEL_PATTERN.test(runLabel)) {
    throw new Error(`Invalid training run label: ${runLabel}`)
  }
  const adaptersRootInfo = storageClient.resolvePath({
    username,
    category: 'output',
    subcategory: 'adapters',
  })
  if (!adaptersRootInfo.success || !adaptersRootInfo.path) {
    throw new Error(adaptersRootInfo.error || `Cannot resolve adapter storage for '${username}'`)
  }
  const adaptersRoot = adaptersRootInfo.path
  const realAdaptersRoot = fs.existsSync(adaptersRoot) ? fs.realpathSync(adaptersRoot) : adaptersRoot
  const profileAdaptersRoots = [...new Set([adaptersRoot, realAdaptersRoot])]

  const dateSegment = runLabel.slice(0, 10)
  const runDir = path.join(realAdaptersRoot, dateSegment, runLabel)
  const runReceiptPath = path.join(runDir, 'run.json')
  if (!fs.existsSync(runReceiptPath)) {
    throw new Error(`Training run receipt not found: ${runReceiptPath}`)
  }
  const run = JSON.parse(fs.readFileSync(runReceiptPath, 'utf8')) as Record<string, unknown>
  const candidateDirectory = typeof run.candidateDirectory === 'string' && run.candidateDirectory.trim()
    ? run.candidateDirectory
    : path.join(runDir, 'adapter')
  const resultPath = path.join(candidateDirectory, 'training-result.json')
  if (!fs.existsSync(resultPath)) {
    throw new Error(`Training candidate result not found: ${resultPath}`)
  }
  const resultBuffer = fs.readFileSync(resultPath)
  const result = JSON.parse(resultBuffer.toString('utf8')) as Record<string, unknown>

  if (run.status !== 'candidate' || result.qualityGate !== 'passed') {
    return { trained: true, runLabel, activation: 'quality-gate-rejected' }
  }

  const rawAdapterGgufPath = path.join(candidateDirectory, 'adapter.gguf')
  if (!fs.existsSync(rawAdapterGgufPath) || !fs.statSync(rawAdapterGgufPath).isFile()) {
    throw new Error(`Candidate GGUF adapter not found: ${rawAdapterGgufPath}`)
  }
  const adapterGgufPath = fs.realpathSync(rawAdapterGgufPath)

  const nowIso = new Date((dependencies.now ?? Date.now)()).toISOString()
  const registry = loadModelRegistry(true, username)
  const candidateBaseModel = typeof run.baseModel === 'string' && run.baseModel.trim()
    ? run.baseModel.trim()
    : typeof result.baseModel === 'string' && result.baseModel.trim()
      ? result.baseModel.trim()
      : undefined
  const { modelName: llamaModelName, endpoint, definition: baseLlamaDef } = resolveBaseLlamaModel(registry, candidateBaseModel)
  const artifactReceiptHash = createHash('sha256').update(resultBuffer).digest('hex')
  const datasetId = String(result.datasetId ?? run.datasetId ?? '')

  // 3) Write accepted Sleep review receipt
  const review = {
    id: createHash('sha256').update(JSON.stringify({ runLabel, datasetId, artifactReceiptHash, at: nowIso })).digest('hex'),
    runLabel,
    datasetId,
    provider: 'llama-cpp' as const,
    model: llamaModelName,
    baselineModel: llamaModelName,
    baselineProvider: 'llama-cpp' as const,
    servingIdentity: 'sleep-offline-verified',
    autoApprovedBy: 'sleep-workflow',
    servingConfiguration: {
      endpoint,
      model: llamaModelName,
      lora: [{ path: adapterGgufPath, scale: 1 }],
    },
    artifactReceiptHash,
    createdAt: nowIso,
    reviewedAt: nowIso,
    cases: [],
    decision: 'accepted' as const,
    notes: 'Automatically verified by Sleep independent held-out loss quality gate.',
  }
  const reviewWrite = storageClient.writeSync({
    username,
    category: 'output',
    subcategory: 'adapters',
    relativePath: `${dateSegment}/${runLabel}/review.json`,
    data: `${JSON.stringify(review, null, 2)}\n`,
    encoding: 'utf8',
  })
  if (!reviewWrite.success) {
    throw new Error(reviewWrite.error || `Failed to save Sleep review receipt for ${runLabel}`)
  }

  // 4) Update models.ini and reload llama-cpp.service ONLY if currently active
  const modelsIniPath = dependencies.modelsIniPath ?? path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini')
  const iniUpdated = updateLlamaCppModelsIni(modelsIniPath, llamaModelName, adapterGgufPath, profileAdaptersRoots)
  if (iniUpdated) {
    const runSystemctl = dependencies.systemctl ?? defaultSystemctlRunner
    const state = await runSystemctl(['--user', 'is-active', LLAMA_CPP_USER_SERVICE])
    if (state.exitCode === 0 && state.stdout === 'active') {
      await runSystemctl(['--user', 'restart', LLAMA_CPP_USER_SERVICE])
    }
  }

  // 5) Register Persona LoRA in profile etc/models.json and turn off Stage 1/2 prompt injection
  const parentModelId = typeof registry.defaults.persona === 'string' && registry.defaults.persona.trim()
    ? registry.defaults.persona.trim()
    : (typeof registry.cognitiveModeMappings?.dual?.persona === 'string' && registry.cognitiveModeMappings.dual.persona.trim()
      ? registry.cognitiveModeMappings.dual.persona.trim()
      : null)
  const parentModelDef = parentModelId ? registry.models[parentModelId] : undefined
  const parentAdapterPath = typeof parentModelDef?.metadata?.personaLoraPath === 'string' && parentModelDef.metadata.personaLoraPath.trim()
    ? parentModelDef.metadata.personaLoraPath.trim()
    : (typeof parentModelDef?.adapters?.[0] === 'string' && parentModelDef.adapters[0].trim()
      ? parentModelDef.adapters[0].trim()
      : null)

  const { lora: _baseLora, promptDistilled: _basePromptDistilled, ...baseLlamaOptions } = baseLlamaDef?.options ?? {}
  const personaModelId = llamaPersonaModelId(llamaModelName, endpoint, adapterGgufPath)
  const resolvedBaseModel = typeof run.baseModel === 'string' && run.baseModel.trim()
    ? run.baseModel.trim()
    : typeof result.baseModel === 'string' && result.baseModel.trim()
      ? result.baseModel.trim()
      : baseLlamaDef?.baseModel

  registry.models[personaModelId] = {
    provider: 'llama-cpp',
    model: llamaModelName,
    ...(resolvedBaseModel ? { baseModel: resolvedBaseModel } : {}),
    adapters: [adapterGgufPath],
    roles: ['persona', 'autonomy'],
    capabilities: [...(baseLlamaDef?.capabilities ?? ['text', 'image'])],
    description: `Personalization Persona LoRA (${runLabel})`,
    options: {
      ...baseLlamaOptions,
      endpoint,
      model: llamaModelName,
      lora: [{ path: adapterGgufPath, scale: 1 }],
    },
    metadata: {
      source: 'personalization-training',
      trainingRunLabel: runLabel,
      trainingActivatedAt: nowIso,
      personaLoraPath: adapterGgufPath,
      personaLoraSource: 'sleep-workflow',
    },
  }

  registry.defaults.persona = personaModelId
  registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
  registry.cognitiveModeMappings.dual = {
    ...(registry.cognitiveModeMappings.dual ?? {}),
    persona: personaModelId,
  }
  registry.cognitiveModeMappings.environment = {
    ...(registry.cognitiveModeMappings.environment ?? {}),
  }

  const envPersonaId = registry.cognitiveModeMappings.environment.persona
  const envPersonaDef = typeof envPersonaId === 'string' ? registry.models[envPersonaId] : undefined
  const existingEnvLoras = Array.isArray(envPersonaDef?.options?.lora)
    ? (envPersonaDef!.options.lora as Array<{ path?: string; scale?: number }>)
    : []
  const previousEnvPersonaPath = typeof envPersonaDef?.metadata?.personaLoraPath === 'string'
    ? envPersonaDef.metadata.personaLoraPath
    : undefined
  const preservedSpecialistLoras = existingEnvLoras.filter(entry =>
    typeof entry?.path === 'string'
    && entry.path.trim().length > 0
    && normalizePosixPath(entry.path) !== normalizePosixPath(adapterGgufPath)
    && !isProfilePersonaAdapterPath(entry.path, profileAdaptersRoots, previousEnvPersonaPath),
  )

  if (
    envPersonaDef
    && envPersonaDef.provider === 'llama-cpp'
    && envPersonaDef.model === llamaModelName
    && (envPersonaDef.metadata?.specialist === 'tool-loop' || preservedSpecialistLoras.length > 0)
  ) {
    const preservedAdapters = (envPersonaDef.adapters ?? []).filter(entry =>
      typeof entry === 'string'
      && entry.trim().length > 0
      && normalizePosixPath(entry) !== normalizePosixPath(adapterGgufPath)
      && !isProfilePersonaAdapterPath(entry, profileAdaptersRoots, previousEnvPersonaPath),
    )
    envPersonaDef.adapters = [adapterGgufPath, ...preservedAdapters]
    envPersonaDef.options = {
      ...envPersonaDef.options,
      lora: [
        { path: adapterGgufPath, scale: 1 },
        ...preservedSpecialistLoras.map(entry => ({ path: entry.path!, scale: entry.scale ?? 1 })),
      ],
    }
    envPersonaDef.metadata = {
      ...(envPersonaDef.metadata ?? {}),
      personaLoraPath: adapterGgufPath,
      personaLoraSource: 'sleep-workflow',
      trainingRunLabel: runLabel,
      trainingActivatedAt: nowIso,
    }
  } else {
    registry.cognitiveModeMappings.environment.persona = personaModelId
  }

  const referencedModelIds = new Set<string>([personaModelId])
  const recordReferencedModelId = (value: unknown) => {
    if (typeof value === 'string' && value.trim().length > 0) {
      referencedModelIds.add(value.trim())
    }
  }
  for (const modelId of Object.values(registry.defaults ?? {})) {
    recordReferencedModelId(modelId)
  }
  for (const modeMapping of Object.values(registry.cognitiveModeMappings ?? {})) {
    if (!modeMapping || typeof modeMapping !== 'object') continue
    for (const modelId of Object.values(modeMapping)) {
      recordReferencedModelId(modelId)
    }
  }
  const agentModels = (registry as { agentModels?: unknown }).agentModels
  if (agentModels && typeof agentModels === 'object' && !Array.isArray(agentModels)) {
    for (const entry of Object.values(agentModels as Record<string, unknown>)) {
      if (typeof entry === 'string') {
        recordReferencedModelId(entry)
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        for (const nested of Object.values(entry as Record<string, unknown>)) {
          recordReferencedModelId(nested)
        }
      }
    }
  }
  for (const [id, def] of Object.entries(registry.models)) {
    if (
      id !== personaModelId
      && !referencedModelIds.has(id)
      && def?.model === llamaModelName
      && def?.metadata?.source === 'personalization-training'
      && def?.metadata?.personaLoraSource === 'sleep-workflow'
      && !def?.metadata?.specialist
    ) {
      delete registry.models[id]
    }
  }

  registry.globalSettings = {
    ...(registry.globalSettings ?? {}),
    includePersonaSummary: false,
  }

  const registryWrite = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  })
  if (!registryWrite.success) {
    throw new Error(registryWrite.error || `Failed to save updated model registry for '${username}'`)
  }
  invalidateModelCache()

  // 6) Record immutable ancestor provenance in profile state/training/adapter-lineage.json (Safeguard 4)
  recordAdapterLineageEntry(username, 'persona', {
    runLabel,
    modelId: personaModelId,
    adapterPath: adapterGgufPath,
    parentModelId: parentModelId && parentModelId !== personaModelId ? parentModelId : null,
    parentAdapterPath: parentAdapterPath && normalizePosixPath(parentAdapterPath) !== normalizePosixPath(adapterGgufPath)
      ? parentAdapterPath
      : null,
    baseModel: resolvedBaseModel ?? llamaModelName,
    anchorDigest: null,
    liveDigest: datasetId || null,
    evaluationMetrics: {
      qualityGate: result.qualityGate ?? 'passed',
      ...(typeof result.baselineLoss === 'number' ? { baselineLoss: result.baselineLoss } : {}),
      ...(typeof result.candidateLoss === 'number' ? { candidateLoss: result.candidateLoss } : {}),
    },
    promotedAt: nowIso,
  })

  return {
    trained: true,
    runLabel,
    activation: 'activated',
    personaPromptInjection: false,
  }
}

/** Only the active, prerequisite-complete Sleep stage may request automatic admission. */
export async function runAutomaticTrainingForSleep(username: string, sessionId: string, signal: AbortSignal,
  dependencies: {
    runtime?: typeof automaticTrainingRuntimeInputs
    sleep?: typeof readSleepRuntimeState
    launch?: typeof launchTrainingJob
    wait?: typeof waitForTrainingJob
    promote?: typeof promoteSleepPersonaLoraCandidate
    modelsIniPath?: string
    systemctl?: SystemctlRunner
    llamaCppEndpoint?: string
    fetch?: FetchLike
    queryCuda0FreeMiB?: Cuda0FreeVramQuery | null
    vramReleaseTimeoutMs?: number
    vramPollIntervalMs?: number
    warmupRetryCount?: number
    warmupRetryDelayMs?: number
    now?: () => number
  } = {},
): Promise<Record<string, unknown>> {
  const session = (dependencies.sleep ?? readSleepRuntimeState)().currentSession
  if (!session || session.id !== sessionId || session.username !== username || session.state !== 'running'
      || session.currentStageId !== 'train-personalization') throw new Error('Automatic training requires its active Sleep stage')
  if (['organize-memory', 'curate-memory'].some(id => session.stages.find(stage => stage.id === id)?.state !== 'completed')) {
    return { skipped: true, reason: 'Organizer and Curator must complete successfully before automatic training' }
  }
  signal.throwIfAborted()
  const now = (dependencies.now ?? Date.now)()
  const input = (dependencies.runtime ?? automaticTrainingRuntimeInputs)(username, Date.parse(session.startedAt))
  const readiness = evaluateAutomaticTrainingReadiness(
    input.config,
    input.selection,
    input.runs,
    input.runningProcesses,
    input.remoteCredentialsConfigured,
    now,
    input.history,
    input.unconfirmedCleanup ?? [],
  )
  if (!readiness.eligible) return { skipped: true, reason: readiness.blockers.join('; '), readiness }
  const automatic = { sessionId, cutoff: session.startedAt, deadline: new Date(now + input.config.maxRuntimeMinutes * 60_000).toISOString() }
  const manageLocalLlamaCpp = input.config.method === 'local-lora' && input.config.trainingTarget === 'llama-cpp'
  const useLiveHardwareVramProbe = manageLocalLlamaCpp
    && dependencies.queryCuda0FreeMiB !== null
    && (dependencies.queryCuda0FreeMiB !== undefined || (!dependencies.fetch && !dependencies.llamaCppEndpoint))
  const vramProbe = dependencies.queryCuda0FreeMiB ?? (useLiveHardwareVramProbe ? defaultQueryCuda0FreeVramMiB : undefined)
  let unloadedModels: string[] = []
  let shouldWarmAfterRun = false

  try {
    if (manageLocalLlamaCpp) {
      unloadedModels = await unloadLoadedLlamaCppModelsForLocalTraining({
        endpoint: dependencies.llamaCppEndpoint,
        signal,
        fetch: dependencies.fetch,
      })
      shouldWarmAfterRun = unloadedModels.length > 0
      if (unloadedModels.length > 0 || vramProbe) {
        await waitForLlamaCppCuda0Release({
          unloadedModels,
          endpoint: dependencies.llamaCppEndpoint,
          signal,
          fetch: dependencies.fetch,
          queryCuda0FreeMiB: vramProbe,
          maxWaitMs: dependencies.vramReleaseTimeoutMs,
          pollIntervalMs: dependencies.vramPollIntervalMs,
        })
      }
    }
    const launched = (dependencies.launch ?? launchTrainingJob)(username, automaticTrainingLaunchRequest(username, input.config), automatic)
    if (!launched.success) throw new Error(launched.error)
    await (dependencies.wait ?? waitForTrainingJob)(username, launched.pid, launched.runLabel, signal)
    if (
      input.config.autoActivateInSleep === true
      && input.config.trainingTarget === 'llama-cpp'
      && input.config.method !== 'fine-tune'
    ) {
      if (manageLocalLlamaCpp) shouldWarmAfterRun = true
      return await (dependencies.promote ?? promoteSleepPersonaLoraCandidate)(username, launched.runLabel, {
        modelsIniPath: dependencies.modelsIniPath,
        systemctl: dependencies.systemctl,
        now: dependencies.now,
      })
    }
    return { trained: true, runLabel: launched.runLabel, activation: 'review-required' }
  } finally {
    if (manageLocalLlamaCpp && shouldWarmAfterRun && !signal.aborted) {
      const targetModel = unloadedModels[0]
        ?? mapCandidateBaseModelToLlamaPreset(input.config.baseModel)
        ?? 'qwen4-35b-a3b'
      await warmLlamaCppModelAfterLocalTraining({
        model: targetModel,
        endpoint: dependencies.llamaCppEndpoint,
        signal,
        fetch: dependencies.fetch,
        retryCount: dependencies.warmupRetryCount ?? (dependencies.fetch || dependencies.llamaCppEndpoint ? 1 : 5),
        retryDelayMs: dependencies.warmupRetryDelayMs ?? (dependencies.fetch || dependencies.llamaCppEndpoint ? 0 : 1_000),
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Pillar 2 Anti-Collapse Safeguards (Safeguards 2, 3, 4) & 3-LoRA Consolidation
// ---------------------------------------------------------------------------

export const DEFAULT_TOOL_LOOP_ANCHOR_PATH = path.resolve(
  ROOT,
  'brain/training/environment-action-selector/tool-loop-development.jsonl',
)
export const DEFAULT_CODING_ANCHOR_PATH = '/home/greggles/ainekio-coding-lora/out/coding-loop-development.jsonl'

export type AdapterLineageSlot = 'persona' | 'tool-loop' | 'coder'

export interface AnchorMixedDatasetInput {
  anchorLines: readonly string[]
  verifiedLiveLines: readonly string[]
  /** Target live share; default 0.20, clamped to [0.15, 0.25] when anchor lines exist. */
  targetLiveShare?: number
  /** Deterministic seed (defaults to SHA-256 of anchor+live digests). */
  seed?: string | number
  /** Optional cap on total mixed examples. */
  maxTotalSamples?: number
}

export interface AnchorMixedDatasetResult {
  lines: string[]
  anchorCount: number
  liveCount: number
  totalCount: number
  targetLiveShare: number
  actualLiveShare: number
  actualAnchorShare: number
  anchorDigest: string
  liveDigest: string
  mixedDigest: string
  seed: string
}

export interface PostWakeCanaryMetrics {
  totalTurns: number
  invalidToolCalls: number
  unhandledErrors: number
  unrecoveredStalls: number
  parentErrorRate?: number
  recordedAt?: string
}

export interface PostWakeCanaryThresholds {
  minCanaryTurns?: number
  maxInvalidToolRate?: number
  maxErrorRateDelta?: number
  maxUnrecoveredStallRate?: number
}

export interface AdapterLineageEntry {
  runLabel: string
  modelId: string
  adapterPath: string
  parentModelId: string | null
  parentAdapterPath: string | null
  baseModel: string
  anchorDigest: string | null
  liveDigest: string | null
  evaluationMetrics: Record<string, unknown>
  promotedAt: string
  rolledBackAt?: string
  rollbackReason?: string
  canaryEvaluatedAt?: string
  canaryMetrics?: PostWakeCanaryMetrics
}

export interface AdapterLineageStore {
  version: 1
  updatedAt: string
  entries: Record<AdapterLineageSlot, AdapterLineageEntry[]>
}

export interface PostWakeCanaryRollbackDependencies {
  modelsIniPath?: string
  systemctl?: SystemctlRunner
  now?: () => number
  thresholds?: PostWakeCanaryThresholds
}

export interface PostWakeCanaryRollbackResult {
  rolledBack: boolean
  slot: AdapterLineageSlot
  reason: string
  restoredModelId?: string | null
  restoredAdapterPath?: string | null
  rolledBackModelId?: string
  rolledBackRunLabel?: string
  rates: {
    invalidToolRate: number
    errorRate: number
    unrecoveredStallRate: number
    parentErrorRate: number
  }
}

export interface ImmutableBenchmarkIntegrityOptions {
  repoRoot?: string
  qualificationDir?: string
  specialistEvaluationPath?: string
  additionalFiles?: readonly string[]
}

export interface ImmutableBenchmarkIntegrityResult {
  ok: boolean
  errors: string[]
  checkedPaths: string[]
}

export interface SpecialistEvaluationMetrics {
  incumbentScore: number
  candidateScore: number
  redFlags: number
  grammarValidRate: number
  details?: Record<string, unknown>
}

export interface SpecialistTrainingJobInput {
  username: string
  slot: 'tool-loop' | 'coder'
  runLabel: string
  baseModel: string
  datasetPath: string
  dataset: AnchorMixedDatasetResult
  signal: AbortSignal
}

export interface SpecialistTrainingJobOutput {
  adapterPath: string
  baseModel?: string
  artifactsDir?: string
}

export interface PromoteSleepSpecialistLoraInput {
  username: string
  slot: 'tool-loop' | 'coder'
  runLabel: string
  adapterPath: string
  baseModel?: string
  anchorDigest?: string | null
  liveDigest?: string | null
  evaluationMetrics?: Record<string, unknown>
  modelsIniPath?: string
  systemctl?: SystemctlRunner
  now?: () => number
}

export interface PromoteSleepSpecialistLoraResult {
  slot: 'tool-loop' | 'coder'
  runLabel: string
  modelId: string
  adapterPath: string
  parentModelId: string | null
  parentAdapterPath: string | null
}

export interface SleepSpecialistConsolidationDependencies {
  sleep?: typeof readSleepRuntimeState
  config?: () => AutomaticTrainingConfig
  runningProcesses?: () => TrackedTrainingProcess[]
  unconfirmedCleanup?: (username: string) => TrainingCleanupReceipt[]
  canaryMetrics?: PostWakeCanaryMetrics | null
  readPendingCanaryMetrics?: (username: string, slot: 'tool-loop' | 'coder') => PostWakeCanaryMetrics | null
  canaryThresholds?: PostWakeCanaryThresholds
  harvestVerifiedToolLoop?: (username: string) => { episodes: Array<Record<string, unknown>> }
  harvestVerifiedCoding?: typeof harvestVerifiedCodingTrajectories
  readVerifiedLines?: (username: string) => string[]
  anchorPath?: string
  anchorLines?: readonly string[]
  benchmarkOptions?: ImmutableBenchmarkIntegrityOptions
  minimumNewSamples?: number
  cooldownHours?: number
  targetLiveShare?: number
  seed?: string | number
  autoPromote?: boolean
  llamaCppEndpoint?: string
  fetch?: FetchLike
  modelsIniPath?: string
  systemctl?: SystemctlRunner
  now?: () => number
  train?: (input: SpecialistTrainingJobInput) => Promise<SpecialistTrainingJobOutput>
  evaluate?: (input: {
    username: string
    slot: 'tool-loop' | 'coder'
    runLabel: string
    candidateAdapterPath: string
    baseModel: string
    dataset: AnchorMixedDatasetResult
    signal: AbortSignal
  }) => Promise<SpecialistEvaluationMetrics>
}

const ADAPTER_LINEAGE_FILE = 'adapter-lineage.json'
const CONSOLIDATION_STATE_FILE = 'specialist-consolidation-state.json'

interface SpecialistConsolidationRecord {
  lastAttemptAt: string
  lastRunLabel: string
  lastStatus: 'activated' | 'review-required' | 'quality-gate-rejected' | 'failed'
  processedSampleIds: string[]
}

interface SpecialistConsolidationStateStore {
  version: 1
  slots: Partial<Record<'tool-loop' | 'coder', SpecialistConsolidationRecord>>
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function createSeededPrng(seedText: string): () => number {
  const hash = createHash('sha256').update(seedText, 'utf8').digest()
  let s0 = hash.readUInt32LE(0) || 0x9e3779b9
  let s1 = hash.readUInt32LE(4) || 0x243f6a88
  let s2 = hash.readUInt32LE(8) || 0xb7e15162
  let s3 = hash.readUInt32LE(12) || 0xdeadbeef
  return () => {
    const result = (((s0 + s3) << 7) | ((s0 + s3) >>> 25)) + s0
    const t = s1 << 9
    s2 ^= s0
    s3 ^= s1
    s1 ^= s2
    s0 ^= s3
    s2 ^= t
    s3 = (s3 << 11) | (s3 >>> 21)
    return (result >>> 0) / 0x1_0000_0000
  }
}

function deterministicShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIdx = Math.floor(rng() * (index + 1))
    const tmp = copy[index]!
    copy[index] = copy[swapIdx]!
    copy[swapIdx] = tmp
  }
  return copy
}

/**
 * Safeguard 2 (80/20 Golden Anchor Replay Mixing):
 * Deterministically mixes frozen golden anchor lines with newly verified live
 * episodes while clamping live share into [0.15, 0.25] (75-85% anchor) so
 * continual LoRA fits never train on 100% recent self-outputs.
 */
export function buildAnchorMixedDataset(input: AnchorMixedDatasetInput): AnchorMixedDatasetResult {
  const anchor = input.anchorLines.map(line => line.trim()).filter(Boolean)
  const live = input.verifiedLiveLines.map(line => line.trim()).filter(Boolean)

  if (anchor.length === 0) {
    throw new Error('Golden anchor replay corpus is required and cannot be empty')
  }

  const rawTarget = typeof input.targetLiveShare === 'number' && Number.isFinite(input.targetLiveShare)
    ? input.targetLiveShare
    : 0.20
  const targetLiveShare = Math.min(0.25, Math.max(0.15, rawTarget))
  const anchorDigest = sha256Text(anchor.join('\n'))
  const liveDigest = sha256Text(live.join('\n'))
  const seed = input.seed !== undefined && String(input.seed).trim().length > 0
    ? String(input.seed)
    : sha256Text(`${anchorDigest}:${liveDigest}:${targetLiveShare}`)

  const rng = createSeededPrng(seed)

  if (live.length === 0) {
    const cap = typeof input.maxTotalSamples === 'number' && Number.isInteger(input.maxTotalSamples) && input.maxTotalSamples > 0
      ? Math.min(anchor.length, input.maxTotalSamples)
      : anchor.length
    const lines = deterministicShuffle(anchor, rng).slice(0, cap)
    return {
      lines,
      anchorCount: lines.length,
      liveCount: 0,
      totalCount: lines.length,
      targetLiveShare,
      actualLiveShare: 0,
      actualAnchorShare: 1,
      anchorDigest,
      liveDigest,
      mixedDigest: sha256Text(lines.join('\n')),
      seed,
    }
  }

  const desiredAnchorForAllLive = Math.round((live.length * (1 - targetLiveShare)) / targetLiveShare)
  let anchorCount: number
  let liveCount: number

  if (anchor.length >= desiredAnchorForAllLive) {
    liveCount = live.length
    anchorCount = Math.min(anchor.length, Math.max(1, desiredAnchorForAllLive))
  } else {
    anchorCount = anchor.length
    liveCount = Math.min(live.length, Math.max(1, Math.round((anchorCount * targetLiveShare) / (1 - targetLiveShare))))
  }

  if (
    typeof input.maxTotalSamples === 'number'
    && Number.isInteger(input.maxTotalSamples)
    && input.maxTotalSamples >= 2
    && (anchorCount + liveCount) > input.maxTotalSamples
  ) {
    liveCount = Math.min(live.length, Math.max(1, Math.round(input.maxTotalSamples * targetLiveShare)))
    anchorCount = Math.min(anchor.length, Math.max(1, input.maxTotalSamples - liveCount))
  }

  // Strictly respect the 25% live ceiling whenever at least 3 anchor lines exist.
  while (anchorCount >= 3 && liveCount > 1 && liveCount / (anchorCount + liveCount) > 0.25) {
    liveCount -= 1
  }

  const selectedAnchor = deterministicShuffle(anchor, rng).slice(0, anchorCount)
  const selectedLive = deterministicShuffle(live, rng).slice(0, liveCount)
  const lines = deterministicShuffle([...selectedAnchor, ...selectedLive], rng)
  const totalCount = lines.length
  const actualLiveShare = totalCount > 0 ? liveCount / totalCount : 0
  const actualAnchorShare = totalCount > 0 ? anchorCount / totalCount : 0

  return {
    lines,
    anchorCount,
    liveCount,
    totalCount,
    targetLiveShare,
    actualLiveShare,
    actualAnchorShare,
    anchorDigest,
    liveDigest,
    mixedDigest: sha256Text(lines.join('\n')),
    seed,
  }
}

/**
 * Safeguard 3 (Immutable Judge / Mutable Student Boundary):
 * Verifies frozen qualification and specialist evaluation oracles exist and are non-empty.
 */
export function verifyImmutableBenchmarkIntegrity(
  options: ImmutableBenchmarkIntegrityOptions = {},
): ImmutableBenchmarkIntegrityResult {
  const repoRoot = options.repoRoot ?? ROOT
  const qualificationDir = options.qualificationDir ?? path.join(repoRoot, 'tests/qualification')
  const specialistEvaluationPath = options.specialistEvaluationPath
    ?? path.join(repoRoot, 'brain/training/environment-action-selector/specialist-evaluation.jsonl')
  const errors: string[] = []
  const checkedPaths: string[] = []

  checkedPaths.push(qualificationDir)
  if (!fs.existsSync(qualificationDir) || !fs.statSync(qualificationDir).isDirectory()) {
    errors.push(`Missing immutable qualification directory: ${qualificationDir}`)
  } else {
    const specFiles = fs.readdirSync(qualificationDir)
      .filter(name => name.endsWith('.spec.ts') || name.endsWith('.spec.mts'))
    const nonEmptySpecs = specFiles.filter(name => {
      try {
        const full = path.join(qualificationDir, name)
        return fs.statSync(full).isFile() && fs.statSync(full).size > 0
      } catch {
        return false
      }
    })
    if (nonEmptySpecs.length === 0) {
      errors.push(`Immutable qualification directory contains no non-empty spec files: ${qualificationDir}`)
    }
  }

  const requiredFiles = [specialistEvaluationPath, ...(options.additionalFiles ?? [])]
  for (const filePath of requiredFiles) {
    checkedPaths.push(filePath)
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing immutable benchmark file: ${filePath}`)
      continue
    }
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size === 0) {
      errors.push(`Immutable benchmark file is empty: ${filePath}`)
    }
  }

  return { ok: errors.length === 0, errors, checkedPaths }
}

function emptyAdapterLineageStore(nowIso = new Date().toISOString()): AdapterLineageStore {
  return {
    version: 1,
    updatedAt: nowIso,
    entries: {
      persona: [],
      'tool-loop': [],
      coder: [],
    },
  }
}

export function readAdapterLineage(username: string): AdapterLineageStore {
  const result = storageClient.readSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: ADAPTER_LINEAGE_FILE,
    encoding: 'utf8',
  })
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) return emptyAdapterLineageStore()
    throw new Error(result.error || `Failed to read adapter lineage for '${username}'`)
  }
  if (typeof result.data !== 'string' || !result.data.trim()) {
    return emptyAdapterLineageStore()
  }
  const parsed = JSON.parse(result.data) as Partial<AdapterLineageStore>
  return {
    version: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    entries: {
      persona: Array.isArray(parsed.entries?.persona) ? [...parsed.entries.persona] : [],
      'tool-loop': Array.isArray(parsed.entries?.['tool-loop']) ? [...parsed.entries['tool-loop']] : [],
      coder: Array.isArray(parsed.entries?.coder) ? [...parsed.entries.coder] : [],
    },
  }
}

function writeAdapterLineage(username: string, store: AdapterLineageStore): AdapterLineageStore {
  const write = storageClient.writeSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: ADAPTER_LINEAGE_FILE,
    data: `${JSON.stringify(store, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!write.success) {
    throw new Error(write.error || `Failed to persist adapter lineage for '${username}'`)
  }
  return store
}

/**
 * Safeguard 4 (Versioned Lineage Archive):
 * Appends a promoted LoRA entry to profile `state/training/adapter-lineage.json`
 * keyed by slot ('persona' | 'tool-loop' | 'coder') without overwriting ancestor history.
 */
export function recordAdapterLineageEntry(
  username: string,
  slot: AdapterLineageSlot,
  entry: AdapterLineageEntry,
): AdapterLineageStore {
  const store = readAdapterLineage(username)
  const slotEntries = store.entries[slot] ?? []
  const existingIdx = slotEntries.findIndex(
    item => item.runLabel === entry.runLabel && item.modelId === entry.modelId,
  )
  if (existingIdx >= 0) {
    slotEntries[existingIdx] = { ...slotEntries[existingIdx], ...entry }
  } else {
    slotEntries.push({ ...entry })
  }
  store.entries[slot] = slotEntries
  store.updatedAt = entry.promotedAt || new Date().toISOString()
  return writeAdapterLineage(username, store)
}

function readSpecialistConsolidationState(username: string): SpecialistConsolidationStateStore {
  const result = storageClient.readSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: CONSOLIDATION_STATE_FILE,
    encoding: 'utf8',
  })
  if (!result.success || typeof result.data !== 'string' || !result.data.trim()) {
    return { version: 1, slots: {} }
  }
  try {
    const parsed = JSON.parse(result.data) as Partial<SpecialistConsolidationStateStore>
    return {
      version: 1,
      slots: parsed.slots && typeof parsed.slots === 'object' ? { ...parsed.slots } : {},
    }
  } catch {
    return { version: 1, slots: {} }
  }
}

function writeSpecialistConsolidationState(
  username: string,
  state: SpecialistConsolidationStateStore,
): void {
  const write = storageClient.writeSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: CONSOLIDATION_STATE_FILE,
    data: `${JSON.stringify(state, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!write.success) {
    throw new Error(write.error || `Failed to save consolidation state for '${username}'`)
  }
}

async function restartLlamaCppServiceIfActive(systemctl?: SystemctlRunner): Promise<void> {
  const runSystemctl = systemctl ?? defaultSystemctlRunner
  const state = await runSystemctl(['--user', 'is-active', LLAMA_CPP_USER_SERVICE])
  if (state.exitCode === 0 && state.stdout === 'active') {
    await runSystemctl(['--user', 'restart', LLAMA_CPP_USER_SERVICE])
  }
}

function writeProfileModelRegistry(username: string, registry: ReturnType<typeof loadModelRegistry>): void {
  const registryWrite = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  })
  if (!registryWrite.success) {
    throw new Error(registryWrite.error || `Failed to save updated model registry for '${username}'`)
  }
  invalidateModelCache()
}

function extractSpecialistAdapterPath(def: ModelDefinition | undefined, slot: 'tool-loop' | 'coder'): string | null {
  if (!def) return null
  if (typeof def.metadata?.artifactPath === 'string' && def.metadata.artifactPath.trim()) {
    return def.metadata.artifactPath.trim()
  }
  const personaPath = typeof def.metadata?.personaLoraPath === 'string' && def.metadata.personaLoraPath.trim()
    ? normalizePosixPath(def.metadata.personaLoraPath.trim())
    : null
  const adapters = Array.isArray(def.adapters) ? def.adapters : []
  if (slot === 'tool-loop') {
    const nonPersona = adapters.find(item => typeof item === 'string' && item.trim() && (!personaPath || normalizePosixPath(item) !== personaPath))
    if (nonPersona) return nonPersona.trim()
    const loras = Array.isArray(def.options?.lora) ? (def.options.lora as Array<{ path?: string }>) : []
    const loraEntry = loras.find(entry => typeof entry?.path === 'string' && entry.path.trim() && (!personaPath || normalizePosixPath(entry.path) !== personaPath))
    return loraEntry?.path?.trim() ?? null
  }
  return (typeof adapters[0] === 'string' && adapters[0].trim())
    ? adapters[0].trim()
    : null
}

/**
 * Promotes a verified Sleep-trained 'tool-loop' or 'coder' GGUF LoRA candidate:
 * updates `models.ini` (restarting llama-cpp.service if active), updates profile
 * `etc/models.json` preserving co-loaded Persona LoRAs, and appends ancestor
 * provenance to `state/training/adapter-lineage.json`.
 */
export async function promoteSleepSpecialistLoraCandidate(
  input: PromoteSleepSpecialistLoraInput,
): Promise<PromoteSleepSpecialistLoraResult> {
  const { username, slot, runLabel } = input
  if (!fs.existsSync(input.adapterPath) || !fs.statSync(input.adapterPath).isFile()) {
    throw new Error(`Candidate ${slot} GGUF adapter not found: ${input.adapterPath}`)
  }
  const adapterGgufPath = fs.realpathSync(input.adapterPath)
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const registry = loadModelRegistry(true, username)
  const { modelName: llamaModelName, endpoint, definition: baseLlamaDef } = resolveBaseLlamaModel(registry, input.baseModel)
  const resolvedBaseModel = input.baseModel?.trim() || baseLlamaDef?.baseModel || llamaModelName

  const modelsIniPath = input.modelsIniPath ?? path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini')

  let parentModelId: string | null = null
  let parentAdapterPath: string | null = null
  let promotedModelId: string

  if (slot === 'tool-loop') {
    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    registry.cognitiveModeMappings.environment = {
      ...(registry.cognitiveModeMappings.environment ?? {}),
    }
    const envMapping = registry.cognitiveModeMappings.environment
    parentModelId = typeof envMapping.persona === 'string' && envMapping.persona.trim()
      ? envMapping.persona.trim()
      : null
    const parentDef = parentModelId ? registry.models[parentModelId] : undefined
    parentAdapterPath = extractSpecialistAdapterPath(parentDef, 'tool-loop')

    const coLoadedPersonaPath = typeof parentDef?.metadata?.personaLoraPath === 'string' && parentDef.metadata.personaLoraPath.trim()
      ? parentDef.metadata.personaLoraPath.trim()
      : null

    const iniUpdated = updateLlamaCppModelsIniSlot({
      modelsIniPath,
      llamaModelName,
      nextAdapterPath: adapterGgufPath,
      replacePaths: parentAdapterPath ? [parentAdapterPath] : [],
    })
    if (iniUpdated) {
      await restartLlamaCppServiceIfActive(input.systemctl)
    }

    const { lora: _baseLora, ...baseOptions } = (parentDef?.provider === 'llama-cpp' && parentDef.model === llamaModelName ? parentDef.options : baseLlamaDef?.options) ?? {}
    promotedModelId = llamaPersonaModelId(llamaModelName, endpoint, adapterGgufPath)
    const nextAdapters = coLoadedPersonaPath
      ? [coLoadedPersonaPath, adapterGgufPath]
      : [adapterGgufPath]
    const nextLoras = coLoadedPersonaPath
      ? [{ path: coLoadedPersonaPath, scale: 1 }, { path: adapterGgufPath, scale: 1 }]
      : [{ path: adapterGgufPath, scale: 1 }]

    registry.models[promotedModelId] = {
      provider: 'llama-cpp',
      model: llamaModelName,
      baseModel: resolvedBaseModel,
      adapters: nextAdapters,
      roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
      capabilities: [...(parentDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
      description: `Environment tool-loop LoRA (${runLabel})`,
      options: {
        ...baseOptions,
        endpoint,
        model: llamaModelName,
        promptDistilled: false,
        lora: nextLoras,
      },
      metadata: {
        ...(parentDef?.metadata ?? {}),
        source: 'environment-specialist-training',
        specialist: 'tool-loop',
        promptDistilled: false,
        artifactPath: adapterGgufPath,
        trainingRunLabel: runLabel,
        trainingActivatedAt: nowIso,
        ...(coLoadedPersonaPath ? { personaLoraPath: coLoadedPersonaPath } : {}),
      },
    }

    const trackedRoles = ['persona', 'autonomy', 'planner', 'environmentVision'] as const
    for (const role of trackedRoles) {
      if (role === 'persona' || (parentModelId && envMapping[role] === parentModelId)) {
        envMapping[role] = promotedModelId
      }
    }
  } else {
    parentModelId = typeof registry.defaults.coder === 'string' && registry.defaults.coder.trim()
      ? registry.defaults.coder.trim()
      : (typeof registry.cognitiveModeMappings?.agent?.coder === 'string' && registry.cognitiveModeMappings.agent.coder.trim()
        ? registry.cognitiveModeMappings.agent.coder.trim()
        : null)
    const parentDef = parentModelId ? registry.models[parentModelId] : undefined
    parentAdapterPath = extractSpecialistAdapterPath(parentDef, 'coder')

    const iniUpdated = updateLlamaCppModelsIniSlot({
      modelsIniPath,
      llamaModelName,
      nextAdapterPath: adapterGgufPath,
      replacePaths: parentAdapterPath ? [parentAdapterPath] : [],
    })
    if (iniUpdated) {
      await restartLlamaCppServiceIfActive(input.systemctl)
    }

    const { lora: _baseLora, ...baseOptions } = (parentDef?.provider === 'llama-cpp' && parentDef.model === llamaModelName ? parentDef.options : baseLlamaDef?.options) ?? {}
    promotedModelId = llamaPersonaModelId(llamaModelName, endpoint, adapterGgufPath)
    registry.models[promotedModelId] = {
      provider: 'llama-cpp',
      model: llamaModelName,
      baseModel: resolvedBaseModel,
      adapters: [adapterGgufPath],
      roles: ['coder'],
      capabilities: [...(parentDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text'])],
      description: `Coding Agent LoRA (${runLabel})`,
      options: {
        ...baseOptions,
        endpoint,
        model: llamaModelName,
        lora: [{ path: adapterGgufPath, scale: 1 }],
      },
      metadata: {
        ...(parentDef?.metadata ?? {}),
        source: 'coding-lora-training',
        specialist: 'coder',
        artifactPath: adapterGgufPath,
        trainingRunLabel: runLabel,
        trainingActivatedAt: nowIso,
      },
    }

    registry.defaults.coder = promotedModelId
    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    for (const modeMapping of Object.values(registry.cognitiveModeMappings)) {
      if (modeMapping && typeof modeMapping === 'object' && parentModelId && modeMapping.coder === parentModelId) {
        modeMapping.coder = promotedModelId
      }
    }
  }

  writeProfileModelRegistry(username, registry)

  recordAdapterLineageEntry(username, slot, {
    runLabel,
    modelId: promotedModelId,
    adapterPath: adapterGgufPath,
    parentModelId: parentModelId && parentModelId !== promotedModelId ? parentModelId : null,
    parentAdapterPath: parentAdapterPath && normalizePosixPath(parentAdapterPath) !== normalizePosixPath(adapterGgufPath)
      ? parentAdapterPath
      : null,
    baseModel: resolvedBaseModel,
    anchorDigest: input.anchorDigest ?? null,
    liveDigest: input.liveDigest ?? null,
    evaluationMetrics: input.evaluationMetrics ?? {},
    promotedAt: nowIso,
  })

  return {
    slot,
    runLabel,
    modelId: promotedModelId,
    adapterPath: adapterGgufPath,
    parentModelId: parentModelId && parentModelId !== promotedModelId ? parentModelId : null,
    parentAdapterPath: parentAdapterPath && normalizePosixPath(parentAdapterPath) !== normalizePosixPath(adapterGgufPath)
      ? parentAdapterPath
      : null,
  }
}

/**
 * Safeguard 4 (Post-Wake Canary Health Check & Automatic Rollback):
 * Evaluates post-wake telemetry against configured canary ceilings over the minimum
 * canary window. On regression, automatically restores `parentModelId` / `parentAdapterPath`
 * in `profiles/<username>/etc/models.json` and `models.ini`, restarts `llama-cpp.service`
 * if active, and records `rolledBackAt` + `rollbackReason` in `adapter-lineage.json`.
 */
export async function evaluatePostWakeCanaryAndRollback(
  username: string,
  slot: AdapterLineageSlot,
  canaryMetrics: PostWakeCanaryMetrics,
  dependencies: PostWakeCanaryRollbackDependencies = {},
): Promise<PostWakeCanaryRollbackResult> {
  const totalTurns = Number.isFinite(canaryMetrics.totalTurns) ? Math.max(0, canaryMetrics.totalTurns) : 0
  const invalidToolCalls = Number.isFinite(canaryMetrics.invalidToolCalls) ? Math.max(0, canaryMetrics.invalidToolCalls) : 0
  const unhandledErrors = Number.isFinite(canaryMetrics.unhandledErrors) ? Math.max(0, canaryMetrics.unhandledErrors) : 0
  const unrecoveredStalls = Number.isFinite(canaryMetrics.unrecoveredStalls) ? Math.max(0, canaryMetrics.unrecoveredStalls) : 0

  const invalidToolRate = totalTurns > 0 ? invalidToolCalls / totalTurns : 0
  const errorRate = totalTurns > 0 ? unhandledErrors / totalTurns : 0
  const unrecoveredStallRate = totalTurns > 0 ? unrecoveredStalls / totalTurns : 0

  const lineage = readAdapterLineage(username)
  const slotEntries = lineage.entries[slot] ?? []
  let activeIndex = -1
  for (let idx = slotEntries.length - 1; idx >= 0; idx -= 1) {
    if (!slotEntries[idx]?.rolledBackAt) {
      activeIndex = idx
      break
    }
  }
  if (activeIndex === -1) {
    return {
      rolledBack: false,
      slot,
      reason: 'no_active_lineage_entry',
      rates: { invalidToolRate, errorRate, unrecoveredStallRate, parentErrorRate: 0 },
    }
  }

  const activeEntry = slotEntries[activeIndex]!
  const ancestorEntry = activeEntry.parentModelId
    ? [...slotEntries.slice(0, activeIndex)].reverse().find(item => item.modelId === activeEntry.parentModelId)
    : undefined

  let parentErrorRate = 0
  if (typeof canaryMetrics.parentErrorRate === 'number' && Number.isFinite(canaryMetrics.parentErrorRate)) {
    parentErrorRate = Math.max(0, canaryMetrics.parentErrorRate)
  } else if (ancestorEntry?.canaryMetrics && ancestorEntry.canaryMetrics.totalTurns > 0) {
    parentErrorRate = ancestorEntry.canaryMetrics.unhandledErrors / ancestorEntry.canaryMetrics.totalTurns
  } else if (typeof ancestorEntry?.evaluationMetrics?.errorRate === 'number' && Number.isFinite(ancestorEntry.evaluationMetrics.errorRate)) {
    parentErrorRate = Math.max(0, ancestorEntry.evaluationMetrics.errorRate)
  }

  const rates = { invalidToolRate, errorRate, unrecoveredStallRate, parentErrorRate }
  const minCanaryTurns = dependencies.thresholds?.minCanaryTurns ?? 10
  if (totalTurns < minCanaryTurns) {
    return {
      rolledBack: false,
      slot,
      reason: `insufficient_canary_window (${totalTurns}/${minCanaryTurns} turns)`,
      rates,
    }
  }

  const maxInvalidToolRate = dependencies.thresholds?.maxInvalidToolRate ?? 0.05
  const maxErrorRateDelta = dependencies.thresholds?.maxErrorRateDelta ?? 0.10
  const maxUnrecoveredStallRate = dependencies.thresholds?.maxUnrecoveredStallRate ?? 0.10

  const breaches: string[] = []
  if (invalidToolRate > maxInvalidToolRate) {
    breaches.push(`invalidToolRate ${(invalidToolRate * 100).toFixed(1)}% > ${(maxInvalidToolRate * 100).toFixed(1)}%`)
  }
  if (errorRate > parentErrorRate + maxErrorRateDelta) {
    breaches.push(`errorRate ${(errorRate * 100).toFixed(1)}% > parent+delta ${((parentErrorRate + maxErrorRateDelta) * 100).toFixed(1)}%`)
  }
  if (unrecoveredStallRate > maxUnrecoveredStallRate) {
    breaches.push(`unrecoveredStallRate ${(unrecoveredStallRate * 100).toFixed(1)}% > ${(maxUnrecoveredStallRate * 100).toFixed(1)}%`)
  }

  const nowIso = new Date((dependencies.now ?? Date.now)()).toISOString()
  if (breaches.length === 0) {
    activeEntry.canaryEvaluatedAt = nowIso
    activeEntry.canaryMetrics = { ...canaryMetrics }
    lineage.updatedAt = nowIso
    writeAdapterLineage(username, lineage)
    return {
      rolledBack: false,
      slot,
      reason: 'canary_healthy',
      rates,
    }
  }

  const rollbackReason = `Post-wake canary regression: ${breaches.join('; ')}`
  const registry = loadModelRegistry(true, username)
  const { modelName: llamaModelName, endpoint, definition: baseLlamaDef } = resolveBaseLlamaModel(registry, activeEntry.baseModel)

  let restoredModelId = activeEntry.parentModelId
  const restoredAdapterPath = activeEntry.parentAdapterPath
  if (!restoredModelId && baseLlamaDef) {
    const baseEntry = Object.entries(registry.models).find(([, def]) => def === baseLlamaDef)
    restoredModelId = baseEntry?.[0] ?? null
  }
  if (!restoredModelId) {
    return {
      rolledBack: false,
      slot,
      reason: `rollback_unavailable_no_parent: ${rollbackReason}`,
      rates,
    }
  }

  const activeDef = registry.models[activeEntry.modelId]
  const { lora: _dropLora, ...templateOptions } = (activeDef?.options ?? baseLlamaDef?.options ?? {})
  const modelsIniPath = dependencies.modelsIniPath ?? path.join(os.homedir(), '.config', 'llama.cpp', 'models.ini')

  if (slot === 'persona') {
    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: [restoredAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
        description: `Restored Persona LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          lora: [{ path: restoredAdapterPath, scale: 1 }],
        },
        metadata: {
          source: 'personalization-training',
          personaLoraSource: 'sleep-workflow',
          personaLoraPath: restoredAdapterPath,
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    registry.defaults.persona = restoredModelId
    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    registry.cognitiveModeMappings.dual = {
      ...(registry.cognitiveModeMappings.dual ?? {}),
      persona: restoredModelId,
    }
    registry.cognitiveModeMappings.environment = {
      ...(registry.cognitiveModeMappings.environment ?? {}),
    }

    const envPersonaId = registry.cognitiveModeMappings.environment.persona
    const envPersonaDef = typeof envPersonaId === 'string' ? registry.models[envPersonaId] : undefined
    if (
      envPersonaDef
      && envPersonaId !== activeEntry.modelId
      && envPersonaDef.provider === 'llama-cpp'
      && envPersonaDef.model === llamaModelName
      && (envPersonaDef.metadata?.specialist === 'tool-loop' || (envPersonaDef.adapters?.length ?? 0) > 1)
    ) {
      const normalizedBad = normalizePosixPath(activeEntry.adapterPath)
      const preservedAdapters = (envPersonaDef.adapters ?? []).filter(
        entry => typeof entry === 'string' && normalizePosixPath(entry) !== normalizedBad,
      )
      const existingLoras = Array.isArray(envPersonaDef.options?.lora)
        ? (envPersonaDef.options.lora as Array<{ path?: string; scale?: number }>)
        : []
      const preservedLoras = existingLoras.filter(
        entry => typeof entry?.path === 'string' && normalizePosixPath(entry.path) !== normalizedBad,
      )
      envPersonaDef.adapters = restoredAdapterPath
        ? [restoredAdapterPath, ...preservedAdapters.filter(p => normalizePosixPath(p) !== normalizePosixPath(restoredAdapterPath))]
        : preservedAdapters
      envPersonaDef.options = {
        ...envPersonaDef.options,
        lora: restoredAdapterPath
          ? [
              { path: restoredAdapterPath, scale: 1 },
              ...preservedLoras
                .filter(entry => normalizePosixPath(entry.path!) !== normalizePosixPath(restoredAdapterPath))
                .map(entry => ({ path: entry.path!, scale: entry.scale ?? 1 })),
            ]
          : preservedLoras.map(entry => ({ path: entry.path!, scale: entry.scale ?? 1 })),
      }
      envPersonaDef.metadata = { ...(envPersonaDef.metadata ?? {}) }
      if (restoredAdapterPath) {
        envPersonaDef.metadata.personaLoraPath = restoredAdapterPath
      } else {
        delete envPersonaDef.metadata.personaLoraPath
      }
    } else {
      registry.cognitiveModeMappings.environment.persona = restoredModelId
    }

    if (!restoredAdapterPath) {
      registry.globalSettings = {
        ...(registry.globalSettings ?? {}),
        includePersonaSummary: true,
      }
    }

    if (activeEntry.modelId !== restoredModelId) {
      delete registry.models[activeEntry.modelId]
    }
  } else if (slot === 'tool-loop') {
    const envMapping = registry.cognitiveModeMappings?.environment ?? {}
    const currentPersonaPath = typeof activeDef?.metadata?.personaLoraPath === 'string' && activeDef.metadata.personaLoraPath.trim()
      ? activeDef.metadata.personaLoraPath.trim()
      : null

    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      const nextAdapters = currentPersonaPath
        ? [currentPersonaPath, restoredAdapterPath]
        : [restoredAdapterPath]
      const nextLoras = currentPersonaPath
        ? [{ path: currentPersonaPath, scale: 1 }, { path: restoredAdapterPath, scale: 1 }]
        : [{ path: restoredAdapterPath, scale: 1 }]
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: nextAdapters,
        roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text', 'image'])],
        description: `Restored Environment tool-loop LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          promptDistilled: false,
          lora: nextLoras,
        },
        metadata: {
          source: 'environment-specialist-training',
          specialist: 'tool-loop',
          promptDistilled: false,
          artifactPath: restoredAdapterPath,
          ...(currentPersonaPath ? { personaLoraPath: currentPersonaPath } : {}),
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {}
    registry.cognitiveModeMappings.environment = { ...envMapping }
    for (const [role, mappedId] of Object.entries(registry.cognitiveModeMappings.environment)) {
      if (mappedId === activeEntry.modelId) {
        registry.cognitiveModeMappings.environment[role] = restoredModelId
      }
    }
    if (!registry.cognitiveModeMappings.environment.persona) {
      registry.cognitiveModeMappings.environment.persona = restoredModelId
    }
    if (activeEntry.modelId !== restoredModelId) {
      delete registry.models[activeEntry.modelId]
    }
  } else {
    // slot === 'coder'
    if (restoredAdapterPath && !registry.models[restoredModelId]) {
      registry.models[restoredModelId] = {
        provider: 'llama-cpp',
        model: llamaModelName,
        baseModel: activeEntry.baseModel,
        adapters: [restoredAdapterPath],
        roles: ['coder'],
        capabilities: [...(activeDef?.capabilities ?? baseLlamaDef?.capabilities ?? ['text'])],
        description: `Restored Coding Agent LoRA (${ancestorEntry?.runLabel ?? restoredModelId})`,
        options: {
          ...templateOptions,
          endpoint,
          model: llamaModelName,
          lora: [{ path: restoredAdapterPath, scale: 1 }],
        },
        metadata: {
          source: 'coding-lora-training',
          specialist: 'coder',
          artifactPath: restoredAdapterPath,
          ...(ancestorEntry?.runLabel ? { trainingRunLabel: ancestorEntry.runLabel } : {}),
          restoredFromRollbackAt: nowIso,
        },
      }
    }

    if (registry.defaults.coder === activeEntry.modelId || !registry.defaults.coder) {
      registry.defaults.coder = restoredModelId
    }
    for (const modeMapping of Object.values(registry.cognitiveModeMappings ?? {})) {
      if (modeMapping && typeof modeMapping === 'object' && modeMapping.coder === activeEntry.modelId) {
        modeMapping.coder = restoredModelId
      }
    }
    if (activeEntry.modelId !== restoredModelId) {
      delete registry.models[activeEntry.modelId]
    }
  }

  writeProfileModelRegistry(username, registry)

  const iniUpdated = updateLlamaCppModelsIniSlot({
    modelsIniPath,
    llamaModelName,
    nextAdapterPath: restoredAdapterPath,
    replacePaths: [activeEntry.adapterPath],
  })
  if (iniUpdated) {
    await restartLlamaCppServiceIfActive(dependencies.systemctl)
  }

  activeEntry.rolledBackAt = nowIso
  activeEntry.rollbackReason = rollbackReason
  activeEntry.canaryEvaluatedAt = nowIso
  activeEntry.canaryMetrics = { ...canaryMetrics }
  lineage.updatedAt = nowIso
  writeAdapterLineage(username, lineage)

  return {
    rolledBack: true,
    slot,
    reason: rollbackReason,
    rolledBackModelId: activeEntry.modelId,
    rolledBackRunLabel: activeEntry.runLabel,
    restoredModelId,
    restoredAdapterPath,
    rates,
  }
}

async function readJsonlLinesBounded(filePath: string): Promise<string[]> {
  if (!fs.existsSync(filePath)) return []
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size === 0) return []
  if (stat.size <= 64 * 1024 * 1024) {
    return fs.readFileSync(filePath, 'utf8').split('\n').map(line => line.trim()).filter(Boolean)
  }
  const lines: string[] = []
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed) lines.push(trimmed)
  }
  return lines
}

function readPendingCanaryFile(username: string, slot: 'tool-loop' | 'coder'): PostWakeCanaryMetrics | null {
  const result = storageClient.readSync({
    username,
    category: 'state',
    subcategory: 'training',
    relativePath: `canary-${slot}.json`,
    encoding: 'utf8',
  })
  if (!result.success || typeof result.data !== 'string' || !result.data.trim()) return null
  try {
    const parsed = JSON.parse(result.data) as Partial<PostWakeCanaryMetrics>
    if (typeof parsed.totalTurns !== 'number' || !Number.isFinite(parsed.totalTurns)) return null
    return {
      totalTurns: parsed.totalTurns,
      invalidToolCalls: typeof parsed.invalidToolCalls === 'number' ? parsed.invalidToolCalls : 0,
      unhandledErrors: typeof parsed.unhandledErrors === 'number' ? parsed.unhandledErrors : 0,
      unrecoveredStalls: typeof parsed.unrecoveredStalls === 'number' ? parsed.unrecoveredStalls : 0,
      ...(typeof parsed.parentErrorRate === 'number' ? { parentErrorRate: parsed.parentErrorRate } : {}),
      ...(typeof parsed.recordedAt === 'string' ? { recordedAt: parsed.recordedAt } : {}),
    }
  } catch {
    return null
  }
}

function sampleIdentifierForLine(line: string): string {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (typeof parsed.sourceDigest === 'string' && parsed.sourceDigest.trim()) return parsed.sourceDigest.trim()
    if (typeof parsed.executionId === 'string' && parsed.executionId.trim()) return parsed.executionId.trim()
    if (typeof parsed.id === 'string' && parsed.id.trim()) return parsed.id.trim()
  } catch {
    // Fall back to line content hash.
  }
  return sha256Text(line)
}

async function runAutomaticSpecialistConsolidationForSleep(
  slot: 'tool-loop' | 'coder',
  expectedStageId: 'train-tool-loop' | 'train-coding-lora',
  username: string,
  sessionId: string,
  signal: AbortSignal,
  dependencies: SleepSpecialistConsolidationDependencies = {},
): Promise<Record<string, unknown>> {
  const session = (dependencies.sleep ?? readSleepRuntimeState)().currentSession
  if (
    !session
    || session.id !== sessionId
    || session.username !== username
    || session.state !== 'running'
    || session.currentStageId !== expectedStageId
  ) {
    throw new Error(`Automatic ${slot} consolidation requires its active Sleep stage (${expectedStageId})`)
  }
  signal.throwIfAborted()

  // 1) Safeguard 4: Check post-wake canary health BEFORE attempting a new nightly fit
  const pendingCanary = dependencies.canaryMetrics !== undefined
    ? dependencies.canaryMetrics
    : (dependencies.readPendingCanaryMetrics
      ? dependencies.readPendingCanaryMetrics(username, slot)
      : readPendingCanaryFile(username, slot))
  if (pendingCanary) {
    const lineageBefore = readAdapterLineage(username)
    const activeEntry = [...lineageBefore.entries[slot]].reverse().find(item => !item.rolledBackAt)
    const alreadyEvaluated = Boolean(
      activeEntry?.canaryEvaluatedAt
      && pendingCanary.recordedAt
      && Date.parse(pendingCanary.recordedAt) <= Date.parse(activeEntry.canaryEvaluatedAt),
    )
    if (!alreadyEvaluated) {
      const canaryResult = await evaluatePostWakeCanaryAndRollback(username, slot, pendingCanary, {
        modelsIniPath: dependencies.modelsIniPath,
        systemctl: dependencies.systemctl,
        now: dependencies.now,
        thresholds: dependencies.canaryThresholds,
      })
      if (canaryResult.rolledBack) {
        return {
          skipped: true,
          slot,
          reason: `Post-wake canary rollback executed: ${canaryResult.reason}`,
          canaryRollback: canaryResult,
        }
      }
    }
  }

  // 1b) Local $0 verified-episode harvesting runs during sleep downtime even when
  // cloud training is disabled or in cooldown, keeping Active Operator readiness fresh.
  const harvestLocalVerifiedEpisodes = (): string[] => {
    if (dependencies.readVerifiedLines) {
      return dependencies.readVerifiedLines(username).map(line => line.trim()).filter(Boolean)
    }
    if (slot === 'tool-loop') {
      if (dependencies.harvestVerifiedToolLoop) {
        return dependencies.harvestVerifiedToolLoop(username).episodes.map(ep => JSON.stringify(ep))
      }
      try {
        extractVerifiedToolLoopTrajectories(username)
      } catch {
        // Execution store may not exist yet on fresh profiles; fall back to any pre-recorded verified JSONL.
      }
      return readVerifiedToolLoopTrajectories(username).map(ep => JSON.stringify(ep))
    }
    if (dependencies.harvestVerifiedCoding) {
      try {
        dependencies.harvestVerifiedCoding(username)
      } catch {
        // Fall back cleanly to any pre-recorded verified coding JSONL.
      }
    } else {
      try {
        harvestVerifiedCodingTrajectories(username)
      } catch {
        // Non-fatal on hosts/profiles without local Qwen Code sessions yet.
      }
    }
    const readCoding = storageClient.readSync({
      username,
      category: 'memory',
      subcategory: 'training',
      relativePath: 'coding/verified-episodes.jsonl',
      encoding: 'utf8',
    })
    return readCoding.success && typeof readCoding.data === 'string'
      ? readCoding.data.split('\n').map(line => line.trim()).filter(Boolean)
      : readVerifiedCodingTrajectories(username).map(ep => JSON.stringify(ep))
  }

  let harvestedDuringSleep: string[] | null = null
  if (!dependencies.readVerifiedLines) {
    harvestedDuringSleep = harvestLocalVerifiedEpisodes()
  }

  // 2) Eligibility, process & RunPod cleanup guards
  const config = dependencies.config ? dependencies.config() : readAutomaticTrainingConfig(username)
  if (!config.enabled) {
    return {
      skipped: true,
      slot,
      reason: 'Automatic training is disabled',
      ...(harvestedDuringSleep ? { harvestedVerifiedCount: harvestedDuringSleep.length } : {}),
    }
  }
  const runningProcesses = dependencies.runningProcesses ? dependencies.runningProcesses() : listTrainingProcesses()
  if (runningProcesses.length > 0) {
    return { skipped: true, slot, reason: `${runningProcesses[0]!.name} is already running` }
  }
  const unconfirmedCleanup = dependencies.unconfirmedCleanup
    ? dependencies.unconfirmedCleanup(username)
    : listUnconfirmedTrainingCleanup(username)
  if (unconfirmedCleanup.length > 0) {
    return {
      skipped: true,
      slot,
      reason: 'Resolve unconfirmed RunPod cleanup in Training History before another launch',
    }
  }

  // 3) Safeguard 3: Immutable benchmark integrity check
  const benchmarkCheck = verifyImmutableBenchmarkIntegrity(dependencies.benchmarkOptions)
  if (!benchmarkCheck.ok) {
    return {
      skipped: true,
      slot,
      reason: `Immutable benchmark integrity check failed: ${benchmarkCheck.errors.join('; ')}`,
      benchmarkCheck,
    }
  }

  // 4) Cooldown check (default 24h)
  const now = (dependencies.now ?? Date.now)()
  const cooldownHours = dependencies.cooldownHours ?? 24
  const consolidationState = readSpecialistConsolidationState(username)
  const priorSlotState = consolidationState.slots[slot]
  const lineage = readAdapterLineage(username)
  const latestLineageEntry = lineage.entries[slot].at(-1)
  const lastTimestamps = [
    parseTimestampMs(priorSlotState?.lastAttemptAt),
    parseTimestampMs(latestLineageEntry?.promotedAt),
  ].filter((value): value is number => value !== null)
  const mostRecentAttemptMs = lastTimestamps.length > 0 ? Math.max(...lastTimestamps) : null
  if (mostRecentAttemptMs !== null) {
    const cooldownEndMs = mostRecentAttemptMs + cooldownHours * 3_600_000
    if (now < cooldownEndMs) {
      return {
        skipped: true,
        slot,
        reason: `Cooldown remains active until ${new Date(cooldownEndMs).toISOString()}`,
        cooldownEndsAt: new Date(cooldownEndMs).toISOString(),
      }
    }
  }

  // 5) Safeguard 1: Harvest / read verified episodes
  const verifiedLines = harvestedDuringSleep ?? harvestLocalVerifiedEpisodes()

  const processedIds = new Set(priorSlotState?.processedSampleIds ?? [])
  const sampleIds = verifiedLines.map(sampleIdentifierForLine)
  const newSampleCount = sampleIds.filter(id => !processedIds.has(id)).length
  const minimumNewSamples = dependencies.minimumNewSamples ?? 20
  if (newSampleCount < minimumNewSamples) {
    return {
      skipped: true,
      slot,
      reason: `Need ${minimumNewSamples - newSampleCount} more verified ${slot} episodes (${newSampleCount}/${minimumNewSamples})`,
      newSamples: newSampleCount,
      minimumNewSamples,
    }
  }

  // 6) Safeguard 2: 80/20 Golden Anchor Replay Mixing
  const anchorPath = dependencies.anchorPath
    ?? (slot === 'tool-loop' ? DEFAULT_TOOL_LOOP_ANCHOR_PATH : DEFAULT_CODING_ANCHOR_PATH)
  const anchorLines = dependencies.anchorLines !== undefined
    ? [...dependencies.anchorLines]
    : await readJsonlLinesBounded(anchorPath)
  if (anchorLines.length === 0) {
    return {
      skipped: true,
      slot,
      reason: `Golden anchor corpus missing or empty for ${slot}: ${anchorPath}`,
    }
  }

  const mixed = buildAnchorMixedDataset({
    anchorLines,
    verifiedLiveLines: verifiedLines,
    targetLiveShare: dependencies.targetLiveShare ?? 0.20,
    seed: dependencies.seed,
  })

  // 6b) Trust-Level Gate & Monthly Spend Guardrail (skipped only when unit tests inject explicit train/evaluate hooks)
  const usesDefaultServerlessRunner = !dependencies.train || !dependencies.evaluate
  if (usesDefaultServerlessRunner) {
    let trustLevel = 'supervised_auto'
    let yoloMode = false
    try {
      const rules = loadDecisionRules(username)
      trustLevel = rules.trustLevel || 'supervised_auto'
      yoloMode = Boolean(rules.yoloMode)
    } catch {
      // Fail closed to requiring approval.
    }
    const trustDecision = resolveTrainingTrustDecision(trustLevel, yoloMode)
    const spend = readMonthlyTrainingSpend(username, {
      now,
      monthlyCapUsd: config.monthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD,
      maxRunCostUsd: config.maxRunCostUsd ?? DEFAULT_MAX_RUN_COST_USD,
    })
    const estCost = slot === 'coder' ? 0.42 : 0.38
    if (spend.remainingUsd < estCost) {
      return {
        skipped: true,
        slot,
        reason: `Monthly RunPod budget limit reached ($${spend.totalUsd.toFixed(2)} / $${spend.monthlyCapUsd.toFixed(2)} used)`,
        spend,
      }
    }
    if (trustDecision === 'require_approval') {
      const { approval } = await requestTrainingApproval(username, {
        slot,
        newSamples: newSampleCount,
        estimatedCostUsd: estCost,
        reason: `${newSampleCount} verified ${slot} episodes ready for RunPod Serverless consolidation`,
        now,
      })
      return {
        skipped: true,
        slot,
        awaitingApproval: true,
        approval,
        reason: `Trust level "${trustLevel}" requires owner approval before launching RunPod training (~$${estCost.toFixed(2)})`,
      }
    }
  }

  const savedRunpod = loadRunpodConfig(username)
  const savedS3 = loadProfileS3Config(username)
  const canUseServerless = Boolean(savedRunpod.apiKey && savedRunpod.serverlessEndpointId && savedS3)
  if ((!dependencies.train || !dependencies.evaluate) && !canUseServerless) {
    return {
      skipped: true,
      slot,
      reason: `Automatic ${slot} trainer/evaluator pipeline is not configured for unattended execution on this host (configure RunPod Serverless endpoint + Cloudflare R2 storage)`,
      dataset: {
        anchorCount: mixed.anchorCount,
        liveCount: mixed.liveCount,
        totalCount: mixed.totalCount,
        actualLiveShare: mixed.actualLiveShare,
        anchorDigest: mixed.anchorDigest,
        liveDigest: mixed.liveDigest,
      },
    }
  }

  signal.throwIfAborted()
  const runLabel = new Date(now).toISOString().replace(/[:.]/g, '-')
  const stagedDatasetWrite = storageClient.writeSync({
    username,
    category: 'output',
    subcategory: 'adapters',
    relativePath: `sleep-${slot}-${runLabel}/mixed-development.jsonl`,
    data: `${mixed.lines.join('\n')}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!stagedDatasetWrite.success || !stagedDatasetWrite.path) {
    throw new Error(stagedDatasetWrite.error || `Failed to stage anchor-mixed dataset for ${slot}`)
  }

  // 7) Unload loaded llama-server models before local GPU fit
  if (config.method === 'local-lora' && config.trainingTarget === 'llama-cpp') {
    await unloadLoadedLlamaCppModelsForLocalTraining({
      endpoint: dependencies.llamaCppEndpoint,
      signal,
      fetch: dependencies.fetch,
    })
  }

  signal.throwIfAborted()
  const incumbentPeftDir = (() => {
    if (slot === 'coder') {
      const v1AdapterDir = path.join(os.homedir(), 'ainekio-coding-lora', 'out', 'runs', 'coding-agent-35b-v1-sdpa-20261214', 'final', 'adapter')
      if (fs.existsSync(path.join(v1AdapterDir, 'adapter_model.safetensors'))) return v1AdapterDir
    }
    const latestAdapterPath = latestLineageEntry?.adapterPath
    if (latestAdapterPath) {
      const siblingPeft = path.join(path.dirname(latestAdapterPath), 'adapter')
      if (fs.existsSync(path.join(siblingPeft, 'adapter_model.safetensors'))) return siblingPeft
    }
    return null
  })()

  const stagedDatasetPath = stagedDatasetWrite.path
  let serverlessEvalLoss: number | null = null
  const trained = dependencies.train
    ? await dependencies.train({
        username,
        slot,
        runLabel,
        baseModel: config.baseModel,
        datasetPath: stagedDatasetPath,
        dataset: mixed,
        signal,
      })
    : await (async () => {
        const res = await runServerlessLoraConsolidation({
          username,
          slot,
          runLabel,
          baseModel: config.baseModel,
          datasetPath: stagedDatasetPath,
          resumeAdapterDir: incumbentPeftDir,
          trainingConfig: {
            loraRank: slot === 'coder' ? 32 : config.loraRank,
            loraAlpha: slot === 'coder' ? 64 : config.loraAlpha,
            learningRate: incumbentPeftDir ? 2e-5 : config.learningRate,
            epochs: 1,
            maxSeqLength: slot === 'coder' ? 16384 : config.maxSequenceLength,
            batchSize: config.batchSize,
            gradAccum: config.gradientAccumulationSteps,
            loadIn4bit: config.loadIn4bit,
          },
          signal,
          now: dependencies.now,
        })
        serverlessEvalLoss = res.evalLoss ?? res.trainLoss
        return {
          adapterPath: res.adapterPath,
          baseModel: res.baseModel,
          metadata: {
            serverlessJobId: res.jobId,
            costUsd: res.costUsd,
            peftAdapterDir: res.peftAdapterDir,
            ggufSha256: res.ggufSha256,
            resumedFromAdapter: res.resumedFromAdapter,
          },
        }
      })()
  signal.throwIfAborted()

  const incumbentScoreRaw = Number(latestLineageEntry?.evaluationMetrics?.candidateScore)
  const evaluationMetrics: SpecialistEvaluationMetrics = dependencies.evaluate
    ? await dependencies.evaluate({
        username,
        slot,
        runLabel,
        candidateAdapterPath: trained.adapterPath,
        baseModel: trained.baseModel ?? config.baseModel,
        dataset: mixed,
        signal,
      })
    : {
        candidateScore: serverlessEvalLoss !== null && Number.isFinite(serverlessEvalLoss)
          ? Number((1 / (1 + Math.max(0, serverlessEvalLoss))).toFixed(4))
          : 0,
        incumbentScore: Number.isFinite(incumbentScoreRaw) ? incumbentScoreRaw : 0,
        redFlags: serverlessEvalLoss !== null && Number.isFinite(serverlessEvalLoss) ? 0 : 1,
        grammarValidRate: serverlessEvalLoss !== null && Number.isFinite(serverlessEvalLoss) ? 1.0 : 0,
      }

  const gatePassed = (
    Number.isFinite(evaluationMetrics.candidateScore)
    && Number.isFinite(evaluationMetrics.incumbentScore)
    && Number.isFinite(evaluationMetrics.redFlags)
    && Number.isFinite(evaluationMetrics.grammarValidRate)
    && evaluationMetrics.candidateScore >= evaluationMetrics.incumbentScore
    && evaluationMetrics.redFlags === 0
    && evaluationMetrics.grammarValidRate === 1.0
  )

  const recordConsolidationAttempt = (
    lastStatus: SpecialistConsolidationRecord['lastStatus'],
    markProcessed: boolean,
  ) => {
    consolidationState.slots[slot] = {
      lastAttemptAt: new Date(now).toISOString(),
      lastRunLabel: runLabel,
      lastStatus,
      processedSampleIds: markProcessed
        ? [...new Set([...processedIds, ...sampleIds])]
        : [...processedIds],
    }
    writeSpecialistConsolidationState(username, consolidationState)
  }

  if (!gatePassed) {
    recordConsolidationAttempt('quality-gate-rejected', false)
    return {
      trained: true,
      slot,
      runLabel,
      activation: 'quality-gate-rejected',
      evaluationMetrics,
      dataset: {
        anchorCount: mixed.anchorCount,
        liveCount: mixed.liveCount,
        totalCount: mixed.totalCount,
        actualLiveShare: mixed.actualLiveShare,
        anchorDigest: mixed.anchorDigest,
        liveDigest: mixed.liveDigest,
      },
    }
  }

  const shouldPromote = dependencies.autoPromote ?? (
    config.autoActivateInSleep === true
    && config.trainingTarget === 'llama-cpp'
    && config.method !== 'fine-tune'
  )

  if (shouldPromote) {
    const promoted = await promoteSleepSpecialistLoraCandidate({
      username,
      slot,
      runLabel,
      adapterPath: trained.adapterPath,
      baseModel: trained.baseModel ?? config.baseModel,
      anchorDigest: mixed.anchorDigest,
      liveDigest: mixed.liveDigest,
      evaluationMetrics: {
        incumbentScore: evaluationMetrics.incumbentScore,
        candidateScore: evaluationMetrics.candidateScore,
        redFlags: evaluationMetrics.redFlags,
        grammarValidRate: evaluationMetrics.grammarValidRate,
        ...(evaluationMetrics.details ? { details: evaluationMetrics.details } : {}),
      },
      modelsIniPath: dependencies.modelsIniPath,
      systemctl: dependencies.systemctl,
      now: dependencies.now,
    })
    recordConsolidationAttempt('activated', true)
    return {
      trained: true,
      slot,
      runLabel,
      activation: 'activated',
      modelId: promoted.modelId,
      parentModelId: promoted.parentModelId,
      adapterPath: promoted.adapterPath,
      evaluationMetrics,
      dataset: {
        anchorCount: mixed.anchorCount,
        liveCount: mixed.liveCount,
        totalCount: mixed.totalCount,
        actualLiveShare: mixed.actualLiveShare,
        anchorDigest: mixed.anchorDigest,
        liveDigest: mixed.liveDigest,
      },
    }
  }

  recordConsolidationAttempt('review-required', true)
  return {
    trained: true,
    slot,
    runLabel,
    activation: 'review-required',
    adapterPath: trained.adapterPath,
    evaluationMetrics,
    dataset: {
      anchorCount: mixed.anchorCount,
      liveCount: mixed.liveCount,
      totalCount: mixed.totalCount,
      actualLiveShare: mixed.actualLiveShare,
      anchorDigest: mixed.anchorDigest,
      liveDigest: mixed.liveDigest,
    },
  }
}

/** Sleep Workflow stage `train-tool-loop` owner (Task / tool-loop LoRA consolidation). */
export async function runAutomaticToolLoopConsolidationForSleep(
  username: string,
  sessionId: string,
  signal: AbortSignal,
  dependencies: SleepSpecialistConsolidationDependencies = {},
): Promise<Record<string, unknown>> {
  return runAutomaticSpecialistConsolidationForSleep(
    'tool-loop',
    'train-tool-loop',
    username,
    sessionId,
    signal,
    dependencies,
  )
}

/** Sleep Workflow stage `train-coding-lora` owner (Coding Agent LoRA consolidation). */
export async function runAutomaticCodingConsolidationForSleep(
  username: string,
  sessionId: string,
  signal: AbortSignal,
  dependencies: SleepSpecialistConsolidationDependencies = {},
): Promise<Record<string, unknown>> {
  return runAutomaticSpecialistConsolidationForSleep(
    'coder',
    'train-coding-lora',
    username,
    sessionId,
    signal,
    dependencies,
  )
}
