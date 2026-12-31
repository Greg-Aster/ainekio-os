import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { readSleepRuntimeState } from '../settings/sleep-runtime.js'
import { ROOT } from '../storage/paths.js'
import { storageClient } from '../storage/storage-client.js'
import type { FetchLike } from '../providers/llama-cpp-training.js'
import type { harvestVerifiedCodingTrajectories } from './coding-training-bank.js'
import type { TrackedTrainingProcess } from './training-process.js'
import type { TrainingCleanupReceipt } from './training-schema.js'
import type { AutomaticTrainingConfig } from './training-automation-config.js'
import type { SystemctlRunner } from './training-automation-llama-ini.js'

export const DEFAULT_TOOL_LOOP_ANCHOR_PATH = path.resolve(
  ROOT,
  'brain/training/environment-action-selector/tool-loop-development.jsonl',
)
export const DEFAULT_CODING_ANCHOR_PATH = path.join(ROOT, 'out', 'coding-lora', 'coding-loop-development.jsonl')
export const CODING_V1_PEFT_DIR = path.join(ROOT, 'out', 'coding-lora', 'runs', 'coding-agent-35b-v3-carbon-64k', 'final', 'adapter')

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
  loraScale?: number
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

export interface SpecialistConsolidationRecord {
  lastAttemptAt: string
  lastRunLabel: string
  lastStatus: 'activated' | 'review-required' | 'quality-gate-rejected' | 'failed'
  processedSampleIds: string[]
}

export interface SpecialistConsolidationStateStore {
  version: 1
  slots: Partial<Record<'tool-loop' | 'coder', SpecialistConsolidationRecord>>
}

export function sha256Text(value: string): string {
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

export function writeAdapterLineage(username: string, store: AdapterLineageStore): AdapterLineageStore {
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

export function readSpecialistConsolidationState(username: string): SpecialistConsolidationStateStore {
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

export function writeSpecialistConsolidationState(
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

