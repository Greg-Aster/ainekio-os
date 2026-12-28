import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { audit } from './audit.js'
import { isProfileEncrypted, isProfileUnlocked } from './encryption.js'
import { systemPaths } from './paths.js'
import { storageClient } from './storage-client.js'
import { acquireLock, assertProfileMemoryAvailable } from './locks.js'
import { DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL } from './model-defaults.js'
import { loadS3ConfigFromEnv } from './s3-upload.js'
import { loadRunpodConfig, saveRunpodConfig } from './runpod-config.js'
import { isTrainingTarget, parseTrainingDataSettings, type CognitiveMode, type TrainingMessage, type TrainingTarget } from './training-schema.js'
import { selectReviewedPersonalizationDataset, type ReviewedPersonalizationDataset } from './training-dataset.js'
import { isPersonaPromptInjectionEnabled } from './persona-lora-lifecycle.js'
import { applyGraduatedPersonaTrainingDataDefaults, readProfileTrainingConfig, updateProfileTrainingConfig } from './training-config.js'
import {
  listTrainingProcesses,
  finalizeTrainingProcess,
  trackTrainingProcess,
  stopTrainingProcesses,
  readTrainingHistoryForUser,
  listUnconfirmedTrainingCleanup,
  trainingLogDirectory,
  type TrainingProcessName,
} from './training-process.js'
import { getUserByUsername } from './users.js'

export type TrainingMethod = 'local-lora' | 'remote-lora' | 'fine-tune'
export type { TrainingTarget } from './training-schema.js'

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const LAUNCH_CONFIG_KEYS = new Set([
  'base_model', 'base_model_revision', 'num_train_epochs', 'max_samples', 'monthly_training', 'days_recent', 'old_samples',
  'lora_rank', 'lora_alpha', 'learning_rate', 'per_device_train_batch_size', 'gradient_accumulation_steps', 'max_seq_length',
  'quantization', 'skipGguf', 'load_in_4bit', 'mode_filter', 'gguf_file', 'gguf_packed', 'offload_embedding', 'local_files_only',
])
const LAUNCH_REQUEST_KEYS = new Set([
  'method', 'trainingTarget', 'runpodConfig', 'trainingConfig', 'reviewedDataset', 'generationEvaluation', 'advancedSettings',
])
const RUNPOD_CONFIG_KEYS = new Set(['apiKey', 'templateId', 'gpuType'])
const ADVANCED_SETTINGS_KEYS = new Set(['enableS3Upload', 'enablePreprocessing'])
const GENERATION_EVALUATION_KEYS = new Set(['cases', 'maxNewTokens', 'temperature', 'topP', 'topK', 'repeatPenalty'])
const GENERATION_EVALUATION_CASE_KEYS = new Set(['id', 'messages'])
const TRAINING_MESSAGE_KEYS = new Set(['role', 'content'])
const REVIEWED_DATASET_KEYS = new Set(['review', 'train', 'evaluation'])
const REVIEWED_DATASET_REVIEW_KEYS = new Set(['reviewedAt', 'reviewer', 'purpose'])

const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]/
const BASE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/
const BASE_MODEL_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function findDisallowedKey(record: Record<string, unknown>, allowed: Set<string>): string | null {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (PROTOTYPE_KEYS.has(key) || !allowed.has(key)) {
      return key
    }
  }
  return null
}

const MAINTAINED_TRAINING_BASES = [
  'unsloth/Qwen4-35B-A3B',
  'Qwen/Qwen4-35B-A3B',
  'unsloth/Qwen3.5-9B',
] as const

export function listTrainingBaseModels(username: string) {
  const saved = readProfileTrainingConfig(username).base_model
  return [...new Set([saved, ...MAINTAINED_TRAINING_BASES, DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL])]
    .filter((model): model is string => typeof model === 'string' && Boolean(model.trim()))
    .map(model => ({
      id: model,
      name: model,
      description: model === saved
        ? 'Saved training base'
        : model.includes('35B-A3B')
          ? '35B MoE remote RunPod LoRA base (exports hot-swappable local llama.cpp adapter.gguf)'
          : model.includes('9B')
            ? '9B local or remote LoRA base'
            : model === DEFAULT_FULL_TRAINING_MODEL
              ? 'Default full fine-tuning base'
              : 'Default training base',
      size: model.includes('35B-A3B') ? '35B MoE + 20.5B Engram (RunPod)' : 'Depends on precision',
      vram: model.includes('35B-A3B') ? '80 GB GPU recommended (A100/H100 on RunPod)' : 'Depends on sequence length and batch size',
      license: 'See the source model card',
    }))
}

export async function getTrainingCapabilities(username: string) {
  const execute = promisify(execFile)
  const info = { hasLocalGPU: false, gpuModel: null as string | null, vramGB: null as number | null,
    freeVramGB: null as number | null, hasUnsloth: false, trainingEnvironmentError: null as string | null,
    hasRunpodKey: false, hasPreviousModel: false,
    hasS3Configured: Boolean(loadS3ConfigFromEnv()) }
  const { hasRunpodCredentials } = await import('./runpod-config.js')
  info.hasRunpodKey = hasRunpodCredentials(username)
  if (process.env.METAHUMAN_MOBILE === 'true') return info
  try {
    const { stdout } = await execute('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], { timeout: 5000 })
    const [name, total, free] = stdout.trim().split('\n')[0].split(',').map(value => value.trim())
    if (!name || !Number.isFinite(Number(total)) || !Number.isFinite(Number(free))) throw new Error('Invalid GPU capability response')
    Object.assign(info, { hasLocalGPU: true, gpuModel: name, vramGB: Number(total) / 1024, freeVramGB: Number(free) / 1024 })
  } catch (error) { info.trainingEnvironmentError = (error as Error).message }
  try {
    await execute(path.join(systemPaths.root, 'venv/bin/python3'), [path.join(systemPaths.root, 'docker/runpod-trainer/train_unsloth.py'), '--check-environment'],
      { timeout: 30000, maxBuffer: 1024 * 1024, env: { ...process.env, UNSLOTH_SKIP_SYSTEM_INSTALL: '1' } })
    info.hasUnsloth = true
  } catch (error) { info.trainingEnvironmentError = 'Training environment check failed: ' + (error as Error).message.slice(-3000) }
  const { listTrainingCandidates } = await import('./adapters.js')
  info.hasPreviousModel = listTrainingCandidates(username).some(candidate => candidate.review?.decision === 'accepted')
  return info
}

export interface TrainingRunpodConfig {
  apiKey: string
  templateId: string
  gpuType: string
}

export interface TrainingLaunchConfig {
  base_model: string
  base_model_revision?: string
  num_train_epochs: number
  max_samples: number | null
  monthly_training?: boolean
  days_recent?: number
  old_samples?: number
  lora_rank: number
  lora_alpha: number
  learning_rate: number
  per_device_train_batch_size: number
  gradient_accumulation_steps: number
  max_seq_length: number
  quantization: string
  skipGguf?: boolean
  load_in_4bit?: boolean
  mode_filter?: CognitiveMode
  gguf_file?: string
  gguf_packed?: boolean
  offload_embedding?: boolean
  local_files_only?: boolean
}

export interface TrainingLaunchRequest {
  method: TrainingMethod
  trainingTarget?: TrainingTarget
  runpodConfig?: TrainingRunpodConfig
  trainingConfig: TrainingLaunchConfig
  reviewedDataset?: ReviewedPersonalizationDataset
  generationEvaluation?: {
    cases: Array<{ id: string; messages: TrainingMessage[] }>
    maxNewTokens: number
    temperature: number
    topP: number
    topK: number
    repeatPenalty: number
  }
  advancedSettings?: {
    enableS3Upload: boolean
    enablePreprocessing: boolean
  }
}

export type TrainingLaunchResult = {
  success: true
  status: 200
  pid: number
  agentName: TrainingProcessName
  runLabel: string
  logFile: string
  message: string
} | {
  success: false
  status: 400 | 409 | 500
  error: string
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validateBaseModel(value: unknown): string | null {
  if (!nonEmptyString(value) || value.length > 300) {
    return 'base_model must be a non-empty model identifier'
  }
  if (
    value !== value.trim()
    || CONTROL_CHARS_PATTERN.test(value)
    || /\s/.test(value)
    || value.startsWith('-')
    || value.includes('..')
    || value.includes('\\')
    || /^[/~.]/.test(value)
    || !BASE_MODEL_PATTERN.test(value)
  ) {
    return 'base_model contains an invalid model identifier'
  }
  return null
}

function validateBaseModelRevision(value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    return 'base_model_revision must be a valid revision identifier'
  }
  if (
    value !== value.trim()
    || CONTROL_CHARS_PATTERN.test(value)
    || /\s/.test(value)
    || value.startsWith('-')
    || value.includes('..')
    || value.includes('//')
    || value.endsWith('/')
    || !BASE_MODEL_REVISION_PATTERN.test(value)
  ) {
    return 'base_model_revision contains an invalid revision identifier'
  }
  return null
}

function validateRunpodConfig(value: unknown, required: boolean): string | null {
  if (value === undefined) {
    return required ? 'Complete RunPod configuration is required' : null
  }
  if (!isPlainObject(value)) {
    return 'Complete RunPod configuration is required'
  }
  const badKey = findDisallowedKey(value, RUNPOD_CONFIG_KEYS)
  if (badKey) {
    return `Unsupported RunPod configuration key: ${badKey}`
  }
  if (required && (!nonEmptyString(value.apiKey) || !nonEmptyString(value.templateId) || !nonEmptyString(value.gpuType))) {
    return 'Complete RunPod configuration is required'
  }
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== 'string' || CONTROL_CHARS_PATTERN.test(value.apiKey) || value.apiKey.length > 512) {
      return 'RunPod apiKey is invalid'
    }
    const trimmedKey = value.apiKey.trim()
    if (trimmedKey && /\s/.test(trimmedKey)) {
      return 'RunPod apiKey must not contain whitespace'
    }
  }
  if (value.templateId !== undefined) {
    if (typeof value.templateId !== 'string' || CONTROL_CHARS_PATTERN.test(value.templateId) || value.templateId.length > 300) {
      return 'RunPod templateId is invalid'
    }
    const trimmedTemplate = value.templateId.trim()
    if (trimmedTemplate && (/\s/.test(trimmedTemplate) || trimmedTemplate.startsWith('-'))) {
      return 'RunPod templateId is invalid'
    }
  }
  if (value.gpuType !== undefined) {
    if (typeof value.gpuType !== 'string' || CONTROL_CHARS_PATTERN.test(value.gpuType) || value.gpuType.length > 300) {
      return 'RunPod gpuType is invalid'
    }
    const trimmedGpu = value.gpuType.trim()
    if (trimmedGpu && trimmedGpu.startsWith('-')) {
      return 'RunPod gpuType is invalid'
    }
  }
  return null
}

function validateGenerationEvaluation(value: unknown): string | null {
  if (value === undefined) return null
  if (!isPlainObject(value)) return 'generationEvaluation must be an object'
  const badKey = findDisallowedKey(value, GENERATION_EVALUATION_KEYS)
  if (badKey) return `Unsupported generationEvaluation key: ${badKey}`

  if (!Array.isArray(value.cases) || value.cases.length === 0) {
    return 'generationEvaluation requires at least one case'
  }
  const seenIds = new Set<string>()
  for (const item of value.cases) {
    if (!isPlainObject(item)) return 'generationEvaluation case must be an object'
    const badCaseKey = findDisallowedKey(item, GENERATION_EVALUATION_CASE_KEYS)
    if (badCaseKey) return `Unsupported generationEvaluation case key: ${badCaseKey}`
    if (!nonEmptyString(item.id) || item.id.length > 200 || CONTROL_CHARS_PATTERN.test(item.id)) {
      return 'generationEvaluation case requires a valid id'
    }
    const caseId = item.id.trim()
    if (seenIds.has(caseId)) return `Duplicate generationEvaluation case id: ${caseId}`
    seenIds.add(caseId)
    if (!Array.isArray(item.messages) || item.messages.length === 0) {
      return 'generationEvaluation case requires at least one message'
    }
    for (const [index, rawMessage] of item.messages.entries()) {
      if (!isPlainObject(rawMessage)) return 'generationEvaluation message must be an object'
      const badMsgKey = findDisallowedKey(rawMessage, TRAINING_MESSAGE_KEYS)
      if (badMsgKey) return `Unsupported generationEvaluation message key: ${badMsgKey}`
      if (!['system', 'user', 'assistant'].includes(String(rawMessage.role))
          || typeof rawMessage.content !== 'string'
          || !rawMessage.content.trim()) {
        return 'generationEvaluation messages require a valid role and non-empty content'
      }
      if (rawMessage.role === 'system' && index !== 0) {
        return 'generationEvaluation allows a system message only at the start'
      }
    }
  }

  if (!Number.isInteger(value.maxNewTokens) || (value.maxNewTokens as number) < 1 || (value.maxNewTokens as number) > 262_144) {
    return 'generationEvaluation.maxNewTokens must be an integer from 1 to 262144'
  }
  if (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2) {
    return 'generationEvaluation.temperature must be from 0 to 2'
  }
  if (typeof value.topP !== 'number' || !Number.isFinite(value.topP) || value.topP <= 0 || value.topP > 1) {
    return 'generationEvaluation.topP must be greater than 0 and no more than 1'
  }
  if (!Number.isInteger(value.topK) || (value.topK as number) < 0 || (value.topK as number) > 1000) {
    return 'generationEvaluation.topK must be an integer from 0 to 1000'
  }
  if (typeof value.repeatPenalty !== 'number' || !Number.isFinite(value.repeatPenalty) || value.repeatPenalty <= 0 || value.repeatPenalty > 10) {
    return 'generationEvaluation.repeatPenalty must be greater than 0 and no more than 10'
  }
  return null
}

function validateReviewedDatasetShape(value: unknown): string | null {
  if (value === undefined) return null
  if (!isPlainObject(value)) return 'reviewedDataset must be an object'
  const badKey = findDisallowedKey(value, REVIEWED_DATASET_KEYS)
  if (badKey) return `Unsupported reviewedDataset key: ${badKey}`
  if (!isPlainObject(value.review)) return 'reviewedDataset.review must be an object'
  const badReviewKey = findDisallowedKey(value.review, REVIEWED_DATASET_REVIEW_KEYS)
  if (badReviewKey) return `Unsupported reviewedDataset.review key: ${badReviewKey}`
  if (!Array.isArray(value.train) || !Array.isArray(value.evaluation)) {
    return 'reviewedDataset requires train and evaluation arrays'
  }
  return null
}

function validateGgufFile(value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) return 'gguf_file must be a non-empty .gguf path'
  const trimmed = value.trim()
  if (value !== trimmed || CONTROL_CHARS_PATTERN.test(value) || value.startsWith('-')
      || value.split(/[\\/]+/).includes('..') || !trimmed.toLowerCase().endsWith('.gguf')) {
    return 'gguf_file contains an invalid .gguf path'
  }
  return null
}

function pickTrainingLaunchConfig(config: TrainingLaunchConfig): TrainingLaunchConfig {
  return {
    base_model: config.base_model,
    ...(config.base_model_revision !== undefined ? { base_model_revision: config.base_model_revision } : {}),
    num_train_epochs: config.num_train_epochs, max_samples: config.max_samples,
    ...(config.monthly_training !== undefined ? { monthly_training: config.monthly_training } : {}),
    ...(config.days_recent !== undefined ? { days_recent: config.days_recent } : {}),
    ...(config.old_samples !== undefined ? { old_samples: config.old_samples } : {}),
    lora_rank: config.lora_rank, lora_alpha: config.lora_alpha, learning_rate: config.learning_rate,
    per_device_train_batch_size: config.per_device_train_batch_size,
    gradient_accumulation_steps: config.gradient_accumulation_steps,
    max_seq_length: config.max_seq_length, quantization: config.quantization,
    ...(config.skipGguf !== undefined ? { skipGguf: config.skipGguf } : {}),
    ...(config.load_in_4bit !== undefined ? { load_in_4bit: config.load_in_4bit } : {}),
    ...(config.mode_filter !== undefined ? { mode_filter: config.mode_filter } : {}),
    ...(config.gguf_file !== undefined ? { gguf_file: config.gguf_file } : {}),
    ...(config.gguf_packed !== undefined ? { gguf_packed: config.gguf_packed } : {}),
    ...(config.offload_embedding !== undefined ? { offload_embedding: config.offload_embedding } : {}),
    ...(config.local_files_only !== undefined ? { local_files_only: config.local_files_only } : {}),
  }
}

function cloneGenerationEvaluation(
  evaluation: NonNullable<TrainingLaunchRequest['generationEvaluation']>,
): NonNullable<TrainingLaunchRequest['generationEvaluation']> {
  return {
    cases: evaluation.cases.map(item => ({
      id: item.id,
      messages: item.messages.map(message => ({ role: message.role, content: message.content })),
    })),
    maxNewTokens: evaluation.maxNewTokens, temperature: evaluation.temperature,
    topP: evaluation.topP, topK: evaluation.topK, repeatPenalty: evaluation.repeatPenalty,
  }
}

export function validateTrainingLaunchConfig(value: unknown): string | null {
  if (!isPlainObject(value)) {
    return 'Training configuration is required'
  }

  const badKey = findDisallowedKey(value, LAUNCH_CONFIG_KEYS)
  if (badKey) {
    return `Unsupported training configuration key: ${badKey}`
  }

  const config = value
  const baseModelError = validateBaseModel(config.base_model)
  if (baseModelError) return baseModelError

  const revisionError = validateBaseModelRevision(config.base_model_revision)
  if (revisionError) return revisionError

  const positiveIntegers: Array<[string, number, number]> = [
    ['num_train_epochs', 1, 50],
    ['per_device_train_batch_size', 1, 128],
    ['gradient_accumulation_steps', 1, 1024],
    ['max_seq_length', 128, 262_144],
  ]
  for (const [field, minimum, maximum] of positiveIntegers) {
    const candidate = config[field]
    if (!Number.isInteger(candidate) || (candidate as number) < minimum || (candidate as number) > maximum) {
      return `${field} must be an integer from ${minimum} to ${maximum}`
    }
  }

  if (config.max_samples !== null && (
    !Number.isInteger(config.max_samples)
    || (config.max_samples as number) < 1
    || (config.max_samples as number) > 1_000_000
  )) {
    return 'max_samples must be null or an integer from 1 to 1000000'
  }
  if (!Number.isInteger(config.lora_rank) || (config.lora_rank as number) < 0 || (config.lora_rank as number) > 1024) {
    return 'lora_rank must be an integer from 0 to 1024'
  }
  if (!Number.isInteger(config.lora_alpha) || (config.lora_alpha as number) < 0 || (config.lora_alpha as number) > 4096) {
    return 'lora_alpha must be an integer from 0 to 4096'
  }
  if (typeof config.learning_rate !== 'number' || !Number.isFinite(config.learning_rate) || config.learning_rate <= 0 || config.learning_rate > 1) {
    return 'learning_rate must be greater than 0 and no more than 1'
  }
  if (!nonEmptyString(config.quantization) || !['f16', 'bf16', 'q8_0', 'q6_k', 'q5_k_m', 'q5_k_s', 'q4_k_m', 'q4_k_s', 'q4_0'].includes(config.quantization.toLowerCase())) {
    return 'Select a supported GGUF quantization'
  }
  if (config.skipGguf !== undefined && typeof config.skipGguf !== 'boolean') {
    return 'skipGguf must be a boolean'
  }
  if (config.load_in_4bit !== undefined && typeof config.load_in_4bit !== 'boolean') return 'load_in_4bit must be a boolean'
  if (config.mode_filter !== undefined && !['dual', 'agent', 'emulation', 'environment'].includes(String(config.mode_filter))) return 'mode_filter is invalid'
  const ggufFileError = validateGgufFile(config.gguf_file)
  if (ggufFileError) return ggufFileError
  if (config.gguf_packed !== undefined && typeof config.gguf_packed !== 'boolean') return 'gguf_packed must be a boolean'
  if (config.gguf_packed === true && !nonEmptyString(config.gguf_file)) return 'gguf_packed requires gguf_file'
  if (config.offload_embedding !== undefined && typeof config.offload_embedding !== 'boolean') return 'offload_embedding must be a boolean'
  if (config.local_files_only !== undefined && typeof config.local_files_only !== 'boolean') return 'local_files_only must be a boolean'
  if (config.monthly_training !== undefined && typeof config.monthly_training !== 'boolean') {
    return 'monthly_training must be a boolean'
  }
  if (config.days_recent !== undefined && (
    !Number.isInteger(config.days_recent)
    || (config.days_recent as number) < 1
    || (config.days_recent as number) > 36_500
  )) {
    return 'days_recent must be an integer from 1 to 36500'
  }
  if (config.old_samples !== undefined && (
    !Number.isInteger(config.old_samples)
    || (config.old_samples as number) < 0
    || (config.old_samples as number) > 1_000_000
  )) {
    return 'old_samples must be an integer from 0 to 1000000'
  }

  return null
}

export function validateTrainingLaunchRequest(value: unknown): string | null {
  if (!isPlainObject(value)) return 'Training launch request is required'
  const badKey = findDisallowedKey(value, LAUNCH_REQUEST_KEYS)
  if (badKey) return `Unsupported training launch request key: ${badKey}`

  const request = value
  const method = request.method
  const trainingTarget = request.trainingTarget ?? 'llama-cpp'

  if (method !== 'local-lora' && method !== 'remote-lora' && method !== 'fine-tune') {
    return `Invalid training method: ${String(method)}`
  }
  if (!isTrainingTarget(trainingTarget)) {
    return `Invalid training target: ${String(trainingTarget)}`
  }

  const configError = validateTrainingLaunchConfig(request.trainingConfig)
  if (configError) return configError
  const config = request.trainingConfig as TrainingLaunchConfig
  if (config.skipGguf === true) return 'Training candidate serving review requires GGUF export'
  if (method !== 'fine-tune' && (!config.lora_rank || !config.lora_alpha)) return 'LoRA rank and alpha must be positive for LoRA training'
  if (method === 'fine-tune' && (config.load_in_4bit || config.gguf_packed)) return 'Full fine-tuning requires unquantized training weights'

  const runpodError = validateRunpodConfig(request.runpodConfig, method === 'remote-lora' || method === 'fine-tune')
  if (runpodError) return runpodError

  if (request.advancedSettings !== undefined) {
    if (!isPlainObject(request.advancedSettings)) return 'advancedSettings must be an object'
    const badAdvancedKey = findDisallowedKey(request.advancedSettings, ADVANCED_SETTINGS_KEYS)
    if (badAdvancedKey) return `Unsupported advancedSettings key: ${badAdvancedKey}`
    if (request.advancedSettings.enableS3Upload !== undefined && typeof request.advancedSettings.enableS3Upload !== 'boolean') {
      return 'advancedSettings.enableS3Upload must be a boolean'
    }
    if (request.advancedSettings.enablePreprocessing !== undefined && typeof request.advancedSettings.enablePreprocessing !== 'boolean') {
      return 'advancedSettings.enablePreprocessing must be a boolean'
    }
  }

  const reviewedError = validateReviewedDatasetShape(request.reviewedDataset)
  if (reviewedError) return reviewedError

  const evaluationError = validateGenerationEvaluation(request.generationEvaluation)
  if (evaluationError) return evaluationError

  return null
}

export function trainingLaunchConfigForProfile(
  username: string,
  overrides: Partial<TrainingLaunchConfig> = {},
): TrainingLaunchConfig {
  const saved = readProfileTrainingConfig(username)
  const baseChangedWithoutExplicitRevision = (
    overrides.base_model !== undefined
    && overrides.base_model !== saved.base_model
    && overrides.base_model_revision === undefined
  )
  const effective = {
    ...saved,
    ...overrides,
    ...(baseChangedWithoutExplicitRevision ? { base_model_revision: undefined } : {}),
  }
  const selected = pickTrainingLaunchConfig({
    base_model: effective.base_model as string, base_model_revision: effective.base_model_revision as string | undefined,
    num_train_epochs: effective.num_train_epochs as number, max_samples: effective.max_samples as number | null,
    monthly_training: effective.monthly_training as boolean | undefined, days_recent: effective.days_recent as number | undefined,
    old_samples: effective.old_samples as number | undefined, lora_rank: effective.lora_rank as number,
    lora_alpha: effective.lora_alpha as number, learning_rate: effective.learning_rate as number,
    per_device_train_batch_size: effective.per_device_train_batch_size as number,
    gradient_accumulation_steps: effective.gradient_accumulation_steps as number,
    max_seq_length: effective.max_seq_length as number, quantization: effective.quantization as string,
    skipGguf: effective.skipGguf as boolean | undefined, load_in_4bit: effective.load_in_4bit as boolean | undefined,
    mode_filter: effective.mode_filter as CognitiveMode | undefined, gguf_file: effective.gguf_file as string | undefined,
    gguf_packed: effective.gguf_packed as boolean | undefined, offload_embedding: effective.offload_embedding as boolean | undefined,
    local_files_only: effective.local_files_only as boolean | undefined,
  })
  const error = validateTrainingLaunchConfig(selected)
  if (error) throw new Error(`Profile training configuration is not launchable: ${error}`)
  return selected
}

export function buildTrainingEnvironmentOverrides(
  request: TrainingLaunchRequest,
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {
    METAHUMAN_DISABLE_S3: request.advancedSettings?.enableS3Upload === true ? '0' : '1',
    METAHUMAN_SKIP_PREPROCESSING: request.advancedSettings?.enablePreprocessing === false ? '1' : '0',
  }
  if (request.runpodConfig) {
    // Do not inject RUNPOD_API_KEY into process environment overrides;
    // lora-trainer.ts loads credentials via loadRunpodConfig(username).
    overrides.RUNPOD_GPU_TYPE = request.runpodConfig.gpuType
    overrides.RUNPOD_TEMPLATE_ID = request.runpodConfig.templateId
  }
  return overrides
}

/** Freeze precisely the engine and data controls admitted for this run. */
export function buildTrainingEngineConfig(
  request: TrainingLaunchRequest, profile: Record<string, unknown>, graduatedPersonaStage = false,
): Record<string, unknown> {
  const error = validateTrainingLaunchRequest(request)
  if (error) throw new Error(error)
  const config = pickTrainingLaunchConfig(request.trainingConfig)
  const dtype = Object.hasOwn(profile, 'dtype') ? profile.dtype : 'bfloat16'
  const packedGguf = config.gguf_packed === true
  const optimizer = Object.hasOwn(profile, 'optimizer') ? profile.optimizer : (packedGguf ? 'adamw_8bit' : 'adamw_torch')
  const dropout = Object.hasOwn(profile, 'lora_dropout') ? profile.lora_dropout : 0
  if (!['bfloat16', 'float16'].includes(String(dtype))) throw new Error('Training dtype must be bfloat16 or float16')
  if (!['adamw_torch', 'adamw_8bit'].includes(String(optimizer))) throw new Error('Training optimizer must be adamw_torch or adamw_8bit')
  if (typeof dropout !== 'number' || !Number.isFinite(dropout) || dropout < 0 || dropout >= 1) throw new Error('LoRA dropout must be from 0 to less than 1')
  const rawData = parseTrainingDataSettings(Object.hasOwn(profile, 'data') ? profile.data : {})
  const data = graduatedPersonaStage ? applyGraduatedPersonaTrainingDataDefaults(rawData) : rawData
  const selectedReviewed = request.reviewedDataset
    ? selectReviewedPersonalizationDataset(request.reviewedDataset, data, new Date().toISOString())
    : undefined
  const reviewedDataset = request.reviewedDataset && selectedReviewed
    ? {
        review: {
          reviewedAt: request.reviewedDataset.review.reviewedAt,
          reviewer: request.reviewedDataset.review.reviewer,
          purpose: request.reviewedDataset.review.purpose,
        },
        train: selectedReviewed.train,
        evaluation: selectedReviewed.evaluation,
      }
    : undefined
  const generationEvaluation = request.generationEvaluation
    ? cloneGenerationEvaluation(request.generationEvaluation)
    : undefined
  const engineConfig: Record<string, unknown> = {
    base_model: config.base_model,
    ...(config.base_model_revision !== undefined ? { base_model_revision: config.base_model_revision } : {}),
    num_train_epochs: config.num_train_epochs, max_samples: config.max_samples,
    ...(config.monthly_training !== undefined ? { monthly_training: config.monthly_training } : {}),
    ...(config.days_recent !== undefined ? { days_recent: config.days_recent } : {}),
    ...(config.old_samples !== undefined ? { old_samples: config.old_samples } : {}),
    lora_rank: config.lora_rank, lora_alpha: config.lora_alpha, learning_rate: config.learning_rate,
    per_device_train_batch_size: config.per_device_train_batch_size,
    gradient_accumulation_steps: config.gradient_accumulation_steps,
    max_seq_length: config.max_seq_length, quantization: config.quantization,
    ...(config.skipGguf !== undefined ? { skipGguf: config.skipGguf } : {}),
    ...(config.mode_filter !== undefined ? { mode_filter: config.mode_filter } : {}),
    ...(config.gguf_file !== undefined ? { gguf_file: config.gguf_file } : {}),
    ...(config.gguf_packed !== undefined ? { gguf_packed: config.gguf_packed } : {}),
    ...(config.offload_embedding !== undefined ? { offload_embedding: config.offload_embedding } : {}),
    ...(config.local_files_only !== undefined ? { local_files_only: config.local_files_only } : (packedGguf ? { local_files_only: true } : {})),
    training_mode: request.method === 'fine-tune' ? 'full_finetune' : 'lora',
    trainingTarget: request.trainingTarget ?? 'llama-cpp',
    data,
    ...(reviewedDataset ? { reviewedDataset } : {}),
    ...(generationEvaluation ? { generationEvaluation } : {}),
    dtype,
    optimizer,
    lora_dropout: dropout,
    load_in_4bit: packedGguf ? false : config.load_in_4bit === true,
    load_in_16bit: packedGguf ? false : config.load_in_4bit !== true,
    chat_template: 'native',
    train_on_responses_only: true,
    gguf_conversion: {
      enabled: config.skipGguf !== true,
      quantization_type: config.quantization,
      ...(request.trainingTarget !== 'ollama' ? { artifact: request.method === 'fine-tune' ? 'model' : 'adapter' } : {}),
    },
  }
  return engineConfig
}

function ensurePrivateDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  const lstat = fs.lstatSync(dirPath)
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error(`Directory is not a regular directory: ${path.basename(dirPath)}`)
  }
  fs.chmodSync(dirPath, 0o700)
}

function writeExclusivePrivateFile(filePath: string, content: string): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(filePath, flags, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, content, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

function openExclusivePrivateLog(filePath: string): number {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(filePath, flags, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function terminateDetachedProcess(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

/**
 * The one process-admission owner used by manual training now and Sleep-triggered
 * automatic training through the finite Sleep workflow.
 */
export interface AutomaticTrainingAdmission { sessionId: string; cutoff: string; deadline: string }

export function launchTrainingJob(username: string, request: TrainingLaunchRequest, automatic?: AutomaticTrainingAdmission): TrainingLaunchResult {
  let lock
  try { lock = acquireLock('training-admission', { exitOnSignal: false }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { success: false, status: 409, error: 'Another training launch is being admitted' }
    throw error
  }
  try { return admitTrainingJob(username, request, automatic) } finally { lock.release() }
}

function admitTrainingJob(username: string, request: TrainingLaunchRequest, automatic?: AutomaticTrainingAdmission): TrainingLaunchResult {
  const trimmedUsername = typeof username === 'string' ? username.trim() : ''
  if (!trimmedUsername || trimmedUsername.includes('/') || trimmedUsername.includes('\\') || trimmedUsername.includes('..')) {
    return { success: false, status: 400, error: 'Invalid training profile username' }
  }
  assertProfileMemoryAvailable(trimmedUsername)
  const storageStatus = storageClient.status(trimmedUsername)
  if (!storageStatus.available) {
    throw new Error(storageStatus.error || 'Training profile storage is locked or unavailable')
  }
  const profileRootInfo = storageClient.resolveProfileRoot(trimmedUsername)
  if (!profileRootInfo.success || !profileRootInfo.profileRoot || profileRootInfo.usingFallback) {
    throw new Error(profileRootInfo.error || 'Training profile storage is unavailable or in read-only fallback mode')
  }
  const profileRoot = profileRootInfo.profileRoot
  const encryptedProfile = isProfileEncrypted(profileRoot)
  if (encryptedProfile && !isProfileUnlocked(profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.')
  }

  const rawRequestObject = isPlainObject(request) ? request : null
  const rawRunpodObject = rawRequestObject && isPlainObject(rawRequestObject.runpodConfig)
    ? rawRequestObject.runpodConfig
    : null
  const callerSuppliedApiKey = Boolean(rawRunpodObject && typeof rawRunpodObject.apiKey === 'string' && rawRunpodObject.apiKey.trim())

  const resolvedRequest: TrainingLaunchRequest = (
    rawRequestObject
    && (rawRequestObject.method === 'remote-lora' || rawRequestObject.method === 'fine-tune')
    && rawRunpodObject
    && !callerSuppliedApiKey
  )
    ? {
        ...(request as TrainingLaunchRequest),
        runpodConfig: {
          ...(rawRunpodObject as unknown as TrainingRunpodConfig),
          apiKey: loadRunpodConfig(trimmedUsername).apiKey?.trim() || '',
        },
      }
    : request
  const requestError = validateTrainingLaunchRequest(resolvedRequest)
  if (requestError) return { success: false, status: 400, error: requestError }

  const method = resolvedRequest.method
  const trainingTarget = resolvedRequest.trainingTarget ?? 'llama-cpp'
  const launchConfig = pickTrainingLaunchConfig(resolvedRequest.trainingConfig)
  const runpodConfig = resolvedRequest.runpodConfig
    ? {
        apiKey: resolvedRequest.runpodConfig.apiKey.trim(),
        templateId: resolvedRequest.runpodConfig.templateId.trim(),
        gpuType: resolvedRequest.runpodConfig.gpuType.trim(),
      }
    : undefined

  const [running] = listTrainingProcesses()
  if (running) {
    return {
      success: false,
      status: 409,
      error: `${running.name} is already running with PID ${running.pid}`,
    }
  }
  if (listUnconfirmedTrainingCleanup().length) return { success: false, status: 409, error: 'A previous training run has unconfirmed RunPod cleanup. Resolve it in that profile\'s Training History before another launch.' }

  const agentMap: Record<TrainingMethod, string> = {
    'local-lora': 'full-cycle-local.ts',
    'remote-lora': 'full-cycle.ts',
    'fine-tune': 'fine-tune-cycle.ts',
  }
  const agentFileName = agentMap[method]
  const agentPath = path.join(systemPaths.brain, 'training', 'personalization', agentFileName)
  if (!fs.existsSync(agentPath)) {
    return { success: false, status: 500, error: `Training agent not found: ${agentFileName}` }
  }

  const tsxPath = path.join(systemPaths.root, 'node_modules', '.bin', 'tsx')
  if (!fs.existsSync(tsxPath)) {
    return { success: false, status: 500, error: 'Training runtime is not installed' }
  }

  const engineConfig = buildTrainingEngineConfig(
    resolvedRequest, readProfileTrainingConfig(trimmedUsername), !isPersonaPromptInjectionEnabled(trimmedUsername),
  )
  if (automatic) engineConfig.automaticAdmission = automatic
  engineConfig.datasetCutoff = automatic?.cutoff ?? new Date().toISOString()

  // Stage run directories, config.json, and console log BEFORE mutating saved profile config.
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dateSegment = timestamp.slice(0, 10)
  const runsRoot = path.join(systemPaths.root, 'metahuman-runs')
  const userRunsDir = path.join(runsRoot, trimmedUsername)
  const dateRunsDir = path.join(userRunsDir, dateSegment)
  const workDirectory = path.join(dateRunsDir, timestamp)
  ensurePrivateDirectory(runsRoot)
  ensurePrivateDirectory(userRunsDir)
  ensurePrivateDirectory(dateRunsDir)
  ensurePrivateDirectory(workDirectory)

  const hasSensitiveInputs = Boolean(resolvedRequest.reviewedDataset || resolvedRequest.generationEvaluation)
  let engineConfigDir = workDirectory
  if (encryptedProfile && hasSensitiveInputs) {
    const profileOutDir = path.join(profileRoot, 'out')
    const profileRunsRoot = path.join(profileOutDir, 'training-runs')
    const profileDateDir = path.join(profileRunsRoot, dateSegment)
    const profileRunDir = path.join(profileDateDir, timestamp)
    ensurePrivateDirectory(profileOutDir)
    ensurePrivateDirectory(profileRunsRoot)
    ensurePrivateDirectory(profileDateDir)
    ensurePrivateDirectory(profileRunDir)
    engineConfigDir = profileRunDir
  }
  const engineConfigPath = path.join(engineConfigDir, 'config.json')
  writeExclusivePrivateFile(engineConfigPath, JSON.stringify(engineConfig, null, 2) + '\n')

  const agentName = agentFileName.replace('.ts', '') as TrainingProcessName
  const logDir = trainingLogDirectory()
  ensurePrivateDirectory(logDir)
  const logPath = path.join(logDir, `${agentName}-${timestamp}.log`)
  const logStream = openExclusivePrivateLog(logPath)
  let logClosed = false
  const closeLog = () => {
    if (logClosed) return
    logClosed = true
    fs.closeSync(logStream)
  }

  let child: ReturnType<typeof spawn>
  const agentArgs = ['--username', trimmedUsername]
  try {
    const shouldConvertToGguf = !launchConfig.skipGguf
    updateProfileTrainingConfig(trimmedUsername, {
      ...launchConfig,
      trainingTarget,
      gguf_conversion: {
        enabled: shouldConvertToGguf,
        quantization_type: launchConfig.quantization,
      },
    })

    if ((method === 'remote-lora' || method === 'fine-tune') && runpodConfig) {
      // NEVER persist a host env-fallback RUNPOD_API_KEY into a caller's profile runpod.json.
      saveRunpodConfig(trimmedUsername, {
        ...(callerSuppliedApiKey ? { apiKey: runpodConfig.apiKey } : {}),
        templateId: runpodConfig.templateId,
        gpuType: runpodConfig.gpuType,
      })
    }

    const inheritedEnv: NodeJS.ProcessEnv = { ...process.env }
    const userRecord = getUserByUsername(trimmedUsername)
    if (!userRecord || userRecord.role !== 'owner') {
      delete inheritedEnv.RUNPOD_API_KEY
      delete inheritedEnv.RUNPOD_TEMPLATE_ID
      delete inheritedEnv.RUNPOD_GPU_TYPE
    }
    const trainingEnv: NodeJS.ProcessEnv = {
      ...inheritedEnv,
      NODE_PATH: [
        path.join(systemPaths.root, 'node_modules'),
        path.join(systemPaths.root, 'packages/cli/node_modules'),
        path.join(systemPaths.root, 'apps/site/node_modules'),
      ].join(':'),
      ...buildTrainingEnvironmentOverrides({
        ...resolvedRequest,
        ...(runpodConfig ? { runpodConfig } : {}),
      }),
      ...(method === 'local-lora'
        ? {
            CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
            ...(launchConfig.gguf_packed === true ? { CUDA_VISIBLE_DEVICES: inheritedEnv.CUDA_VISIBLE_DEVICES || '0' } : {}),
            ...(automatic && trainingTarget === 'llama-cpp' ? { METAHUMAN_SKIP_SERVICE_STOP: '1' } : {}),
          }
        : {}),
      METAHUMAN_TRAINING_CONFIG_PATH: engineConfigPath,
      METAHUMAN_TRAINING_RUN_LABEL: timestamp,
    }

    // Run the worker directly so the tracked PID is its real process identity.
    // Close the parent log FD immediately after spawn so it never leaks for the run's lifetime.
    child = spawn(process.execPath, ['--import', 'tsx', agentPath, ...agentArgs], {
      stdio: ['ignore', logStream, logStream],
      cwd: systemPaths.root,
      env: trainingEnv,
      detached: true,
    })
  } catch (error) {
    closeLog()
    fs.rmSync(engineConfigPath, { force: true })
    fs.rmSync(logPath, { force: true })
    throw error
  }
  closeLog()

  let launchEnded = false
  if (!child.pid) {
    return { success: false, status: 500, error: 'Failed to spawn training agent' }
  }
  const childPid = child.pid

  const finalizeLaunch = (
    event: 'training_completed' | 'training_failed',
    details: Record<string, unknown>,
  ) => {
    if (launchEnded) return
    launchEnded = true
    const endedAt = new Date().toISOString()
    let historyWriteError: string | undefined
    try {
      finalizeTrainingProcess(agentName, childPid, {
        status: details.signal === 'SIGTERM' || details.signal === 'SIGINT' ? 'cancelled' : event === 'training_completed' ? 'completed' : 'failed',
        exitCode: details.exitCode as number | null | undefined,
        signal: details.signal as NodeJS.Signals | null | undefined,
        error: details.error as string | undefined,
      })
    } catch (error) {
      historyWriteError = error instanceof Error ? error.message : String(error)
      console.error('[training] Failed to persist terminal lifecycle marker:', error)
    }
    audit({
      level: event === 'training_completed' ? 'info' : 'error',
      category: 'system',
      event,
      details: {
        agent: agentName,
        method,
        pid: childPid,
        username: trimmedUsername,
        logPath: path.basename(logPath),
        timestamp: endedAt,
        historyWriteError,
        ...details,
      },
      actor: trimmedUsername,
    })
  }

  child.once('error', error => finalizeLaunch('training_failed', { error: error.message }))
  child.once('exit', (code, signal) => {
    finalizeLaunch(code === 0 ? 'training_completed' : 'training_failed', { exitCode: code, signal })
  })

  try {
    trackTrainingProcess(agentName, childPid, { username: trimmedUsername, runLabel: timestamp, logFile: path.basename(logPath), workDirectory })
  } catch (error) {
    launchEnded = true
    terminateDetachedProcess(childPid)
    return {
      success: false,
      status: 500,
      error: `Failed to track training process: ${(error as Error).message}`,
    }
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'training_started',
    details: {
      agent: agentName,
      method,
      trainingTarget,
      pid: childPid,
      username: trimmedUsername,
      config: launchConfig,
      runpodConfig: runpodConfig ? { templateId: runpodConfig.templateId, gpuType: runpodConfig.gpuType } : undefined,
      commandArgs: agentArgs,
      logPath: path.basename(logPath),
    },
    actor: trimmedUsername,
  })

  child.unref()
  return {
    success: true,
    status: 200,
    pid: childPid,
    agentName,
    runLabel: timestamp,
    logFile: path.basename(logPath),
    message: `Training agent ${agentName} started with PID ${childPid}`,
  }
}

/** Await the persisted terminal receipt, including provider cleanup after cancellation. */
export async function waitForTrainingJob(username: string, pid: number, runLabel: string, signal: AbortSignal): Promise<void> {
  let cancellationStartedAt: number | undefined
  const cancel = () => {
    cancellationStartedAt ??= Date.now()
    if (listTrainingProcesses().some(item => item.pid === pid && item.username === username && item.runLabel === runLabel)) stopTrainingProcesses(username)
  }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    while (listTrainingProcesses().some(item => item.pid === pid && item.runLabel === runLabel)) {
      if (cancellationStartedAt && Date.now() - cancellationStartedAt > 180_000) throw new Error('Training cancellation did not finish within three minutes; its process and cleanup receipts remain visible in Training History')
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    const run = readTrainingHistoryForUser(username).find(item => item.pid === pid && item.runLabel === runLabel)
    if (!run || run.status !== 'completed') throw new Error(run?.error ?? 'Training ended without successful completion')
    signal.throwIfAborted()
  } finally { signal.removeEventListener('abort', cancel) }
}
