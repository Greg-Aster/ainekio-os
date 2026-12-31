/**
 * Canonical Unified LoRA Training Orchestrator (`persona`, `tool-loop`, `coder`).
 *
 * Single Core owner for:
 *  - Per-slot readiness & staleness scoring (0–100%) for Governor / Active Operator / UI
 *  - Monthly RunPod USD spend ledger & per-run budget cap ($5.00/mo, $0.75/run defaults)
 *  - Trust-Level gating (low trust -> pending owner approval + notification; high trust -> auto-execute)
 *  - RunPod Serverless Cached Model execution with Cloudflare R2 / S3 presigned artifact transfer
 *  - Candidate artifact checksum verification & automatic remote R2 cleanup
 */

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { submitSystemEvent } from '../buffers/buffer-admission.js'
import { readVerifiedCodingTrajectories } from './coding-training-bank.js'
import { readVerifiedToolLoopTrajectories } from './environment-training-bank.js'
import { loadDecisionRules } from '../auth/identity.js'
import { runRunpodServerlessTrainingJob, type RunpodServerlessTrainingJobResult } from '../providers/runpod.js'
import { loadRunpodConfig } from './runpod-config.js'
import {
  createPresignedS3Url,
  deleteS3Objects,
  downloadFileFromS3,
  loadProfileS3Config,
  uploadFileToS3,
  type S3Config,
} from '../storage/s3-upload.js'
import { storageClient } from '../storage/storage-client.js'
import { readProfileTrainingConfig } from './training-config.js'
import { inspectTrainingDataset } from './training-dataset.js'
import { readTrainingHistoryForUser } from './training-process.js'

const execFileAsync = promisify(execFile)

export type LoraTrainingSlot = 'persona' | 'tool-loop' | 'coder'
export type LoraReadinessStatus =
  | 'fresh'
  | 'accumulating'
  | 'ready'
  | 'awaiting_approval'
  | 'stale'
  | 'over_budget'
  | 'blocked'
export type TrainingTrustDecision = 'auto_approve' | 'require_approval'

export const DEFAULT_MONTHLY_BUDGET_USD = 5.0
export const DEFAULT_MAX_RUN_COST_USD = 0.75
export const DEFAULT_COOLDOWN_HOURS = 96 // 4 days anti-overtraining floor
export const DEFAULT_MIN_NEW_SAMPLES = 30
export const DEFAULT_STALE_DAYS = 14

const SPEND_LEDGER_FILE = 'runpod-spend-ledger.json'
const PENDING_APPROVALS_FILE = 'pending-approvals.json'
const SPECIALIST_CONSOLIDATION_STATE_FILE = 'specialist-consolidation-state.json'
const ADAPTER_LINEAGE_FILE = 'adapter-lineage.json'

const HIGH_TRUST_LEVELS = new Set(['bounded_auto', 'adaptive_auto'])

const SLOT_LABELS: Record<LoraTrainingSlot, string> = {
  persona: 'Persona LoRA',
  'tool-loop': 'Tool-Loop LoRA',
  coder: 'Coding Agent LoRA',
}

const SLOT_ESTIMATED_COST_USD: Record<LoraTrainingSlot, number> = {
  persona: 0.21,
  'tool-loop': 0.38,
  coder: 0.42,
}

export const SLOT_DEFAULT_TRAINING_CONFIG: Record<
  LoraTrainingSlot,
  {
    maxSeqLength: number
    loraRank: number
    loraAlpha: number
    learningRate: number
  }
> = {
  persona: {
    maxSeqLength: 4_096,
    loraRank: 16,
    loraAlpha: 16,
    learningRate: 5.0e-5,
  },
  'tool-loop': {
    maxSeqLength: 16_384,
    loraRank: 32,
    loraAlpha: 32,
    learningRate: 3.0e-5,
  },
  coder: {
    maxSeqLength: 65_536,
    loraRank: 32,
    loraAlpha: 32,
    learningRate: 3.0e-5,
  },
}

export interface TrainingSpendRecord {
  id: string
  slot: LoraTrainingSlot
  timestamp: string
  jobId: string
  executionSeconds: number
  costUsd: number
  status: 'completed' | 'failed'
}

export interface MonthlySpendSummary {
  monthKey: string
  totalUsd: number
  monthlyCapUsd: number
  maxRunCostUsd: number
  remainingUsd: number
  runs: TrainingSpendRecord[]
}

export interface PendingTrainingApproval {
  id: string
  slot: LoraTrainingSlot
  requestedAt: string
  newSamples: number
  estimatedCostUsd: number
  reason: string
  status: 'pending' | 'approved' | 'deferred'
  resolvedAt?: string
}

export interface LoraSlotReadiness {
  slot: LoraTrainingSlot
  label: string
  status: LoraReadinessStatus
  readinessScore: number
  newSamples: number
  minimumNewSamples: number
  totalVerifiedSamples: number
  daysSinceLastTrain: number | null
  cooldownHours: number
  lastTrainedAt: string | null
  estimatedCostUsd: number
  trustLevel: string
  trustDecision: TrainingTrustDecision
  pendingApproval: PendingTrainingApproval | null
  blockers: string[]
  summary: string
}

export interface LoraTrainingOverview {
  evaluatedAt: string
  baseModel: string
  serverlessConfigured: boolean
  serverlessEndpointId: string | null
  r2Configured: boolean
  r2Bucket: string | null
  trustLevel: string
  yoloMode: boolean
  trustDecision: TrainingTrustDecision
  spend: MonthlySpendSummary
  slots: Record<LoraTrainingSlot, LoraSlotReadiness>
  pendingApprovals: PendingTrainingApproval[]
  highestReadinessScore: number
  recommendedSlot: LoraTrainingSlot | null
}

export interface ServerlessLoraTrainRequest {
  username: string
  slot: LoraTrainingSlot
  runLabel: string
  baseModel: string
  datasetPath: string
  evalDatasetPath?: string | null
  manifestPath?: string | null
  resumeAdapterDir?: string | null
  trainingConfig?: {
    loraRank?: number
    loraAlpha?: number
    learningRate?: number
    epochs?: number
    maxSteps?: number
    maxSeqLength?: number
    batchSize?: number
    gradAccum?: number
    seed?: number
    loadIn4bit?: boolean
    skipSmokeTest?: boolean
  }
  signal: AbortSignal
  // Testable dependency injection hooks
  s3Config?: S3Config
  runpodApiKey?: string
  serverlessEndpointId?: string
  runJob?: typeof runRunpodServerlessTrainingJob
  uploadFile?: typeof uploadFileToS3
  downloadFile?: typeof downloadFileFromS3
  deleteObjects?: typeof deleteS3Objects
  presignUrl?: typeof createPresignedS3Url
  now?: () => number
}

export interface ServerlessLoraTrainOutput {
  adapterPath: string
  peftAdapterDir: string
  baseModel: string
  jobId: string
  costUsd: number
  durationSeconds: number
  trainLoss: number | null
  evalLoss: number | null
  ggufSha256: string
  resumedFromAdapter: boolean
}

function monthKeyFor(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 7)
}

function sha256FileSync(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function readJsonMemoryFile<T>(
  username: string,
  relativePath: string,
  fallback: T,
  category: 'memory' | 'state' = 'memory',
): T {
  const read = storageClient.readSync({
    username,
    category,
    subcategory: 'training',
    relativePath,
    encoding: 'utf8',
  })
  if (!read.success || typeof read.data !== 'string') return fallback
  try {
    return JSON.parse(read.data) as T
  } catch {
    return fallback
  }
}

function writeJsonMemoryFile(username: string, relativePath: string, payload: unknown): void {
  const write = storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'training',
    relativePath,
    data: `${JSON.stringify(payload, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!write.success) {
    throw new Error(write.error || `Failed to persist memory/training/${relativePath}`)
  }
}

/**
 * Resolve Trust-Level Gate for autonomous cloud LoRA training:
 * - observe / suggest / supervised_auto -> require owner approval + notification
 * - bounded_auto / adaptive_auto / YOLO -> auto-approve within spend & eval guardrails
 */
export function resolveTrainingTrustDecision(
  trustLevel: string | null | undefined,
  yoloMode = false,
): TrainingTrustDecision {
  if (yoloMode) return 'auto_approve'
  const normalized = String(trustLevel || '').trim().toLowerCase()
  if (HIGH_TRUST_LEVELS.has(normalized)) return 'auto_approve'
  return 'require_approval'
}

export function readTrainingBudgetCaps(username: string): {
  monthlyCapUsd: number
  maxRunCostUsd: number
  cooldownHours: number
  minimumNewSamples: number
} {
  let profileCfg: Record<string, unknown> = {}
  try {
    profileCfg = readProfileTrainingConfig(username) as Record<string, unknown>
  } catch {
    profileCfg = {}
  }
  const automatic = (profileCfg.automatic && typeof profileCfg.automatic === 'object')
    ? (profileCfg.automatic as Record<string, unknown>)
    : {}

  const numOr = (val: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(val)
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback
  }

  return {
    monthlyCapUsd: numOr(automatic.monthlyBudgetUsd, DEFAULT_MONTHLY_BUDGET_USD, 0, 500),
    maxRunCostUsd: numOr(automatic.maxRunCostUsd, DEFAULT_MAX_RUN_COST_USD, 0.05, 50),
    cooldownHours: numOr(automatic.cooldownHours, DEFAULT_COOLDOWN_HOURS, 1, 24 * 90),
    minimumNewSamples: numOr(automatic.minimumNewSamples, DEFAULT_MIN_NEW_SAMPLES, 1, 5000),
  }
}

export function readMonthlyTrainingSpend(
  username: string,
  options: { now?: number; monthlyCapUsd?: number; maxRunCostUsd?: number } = {},
): MonthlySpendSummary {
  const nowMs = options.now ?? Date.now()
  const monthKey = monthKeyFor(nowMs)
  const caps = readTrainingBudgetCaps(username)
  const monthlyCapUsd = options.monthlyCapUsd ?? caps.monthlyCapUsd
  const maxRunCostUsd = options.maxRunCostUsd ?? caps.maxRunCostUsd

  const store = readJsonMemoryFile<{ version: 1; runs: TrainingSpendRecord[] }>(
    username,
    SPEND_LEDGER_FILE,
    { version: 1, runs: [] },
  )
  const monthRuns = (Array.isArray(store.runs) ? store.runs : []).filter(
    r => typeof r?.timestamp === 'string' && r.timestamp.startsWith(monthKey),
  )
  const totalUsd = Number(monthRuns.reduce((sum, r) => sum + (Number.isFinite(r.costUsd) ? r.costUsd : 0), 0).toFixed(4))
  const remainingUsd = Number(Math.max(0, monthlyCapUsd - totalUsd).toFixed(4))

  return {
    monthKey,
    totalUsd,
    monthlyCapUsd,
    maxRunCostUsd,
    remainingUsd,
    runs: monthRuns,
  }
}

export function recordMonthlyTrainingSpend(
  username: string,
  record: Omit<TrainingSpendRecord, 'id'>,
): TrainingSpendRecord {
  const store = readJsonMemoryFile<{ version: 1; runs: TrainingSpendRecord[] }>(
    username,
    SPEND_LEDGER_FILE,
    { version: 1, runs: [] },
  )
  const entry: TrainingSpendRecord = {
    id: `spend-${randomUUID().slice(0, 12)}`,
    ...record,
    costUsd: Number(Math.max(0, record.costUsd).toFixed(4)),
  }
  const runs = [...(Array.isArray(store.runs) ? store.runs : []), entry].slice(-500)
  writeJsonMemoryFile(username, SPEND_LEDGER_FILE, { version: 1, runs })
  return entry
}

export function listPendingTrainingApprovals(username: string): PendingTrainingApproval[] {
  const store = readJsonMemoryFile<{ version: 1; approvals: PendingTrainingApproval[] }>(
    username,
    PENDING_APPROVALS_FILE,
    { version: 1, approvals: [] },
  )
  return (Array.isArray(store.approvals) ? store.approvals : []).filter(item => item.status === 'pending')
}

export async function requestTrainingApproval(
  username: string,
  params: {
    slot: LoraTrainingSlot
    newSamples: number
    estimatedCostUsd: number
    reason: string
    notify?: boolean
    now?: number
  },
): Promise<{ approval: PendingTrainingApproval; created: boolean }> {
  const store = readJsonMemoryFile<{ version: 1; approvals: PendingTrainingApproval[] }>(
    username,
    PENDING_APPROVALS_FILE,
    { version: 1, approvals: [] },
  )
  const approvals = Array.isArray(store.approvals) ? [...store.approvals] : []
  const existing = approvals.find(a => a.slot === params.slot && a.status === 'pending')
  if (existing) {
    existing.newSamples = params.newSamples
    existing.estimatedCostUsd = params.estimatedCostUsd
    existing.reason = params.reason
    writeJsonMemoryFile(username, PENDING_APPROVALS_FILE, { version: 1, approvals })
    return { approval: existing, created: false }
  }

  const approval: PendingTrainingApproval = {
    id: `train-approval-${params.slot}-${randomUUID().slice(0, 8)}`,
    slot: params.slot,
    requestedAt: new Date(params.now ?? Date.now()).toISOString(),
    newSamples: params.newSamples,
    estimatedCostUsd: Number(params.estimatedCostUsd.toFixed(2)),
    reason: params.reason,
    status: 'pending',
  }
  approvals.push(approval)
  writeJsonMemoryFile(username, PENDING_APPROVALS_FILE, { version: 1, approvals: approvals.slice(-100) })

  if (params.notify !== false) {
    try {
      await submitSystemEvent(
        username,
        `[Training Approval Needed] ${SLOT_LABELS[params.slot]} is ready for incremental RunPod Serverless consolidation (${params.newSamples} new verified samples, est. ~$${approval.estimatedCostUsd.toFixed(2)}). Trust level requires your approval — approve or defer in Agency → Active Operator or AI Training.`,
        {
          source: 'lora-trainer',
          approvalId: approval.id,
          slot: params.slot,
          estimatedCostUsd: approval.estimatedCostUsd,
        },
      )
    } catch {
      // Non-fatal if buffer write is unavailable in isolated tests.
    }
  }

  return { approval, created: true }
}

export function resolveTrainingApproval(
  username: string,
  approvalId: string,
  decision: 'approved' | 'deferred',
  now = Date.now(),
): PendingTrainingApproval | null {
  const store = readJsonMemoryFile<{ version: 1; approvals: PendingTrainingApproval[] }>(
    username,
    PENDING_APPROVALS_FILE,
    { version: 1, approvals: [] },
  )
  const approvals = Array.isArray(store.approvals) ? [...store.approvals] : []
  const target = approvals.find(item => item.id === approvalId)
  if (!target) return null
  target.status = decision
  target.resolvedAt = new Date(now).toISOString()
  writeJsonMemoryFile(username, PENDING_APPROVALS_FILE, { version: 1, approvals })
  return target
}

function readSlotConsolidationTimestamps(username: string): {
  slots: Record<string, { lastAttemptAt?: string; processedSampleIds?: string[] }>
  lineage: Record<string, Array<{ promotedAt?: string; adapterPath?: string }>>
} {
  const state = readJsonMemoryFile<{ slots?: Record<string, { lastAttemptAt?: string; processedSampleIds?: string[] }> }>(
    username,
    SPECIALIST_CONSOLIDATION_STATE_FILE,
    { slots: {} },
  )
  const lineage = readJsonMemoryFile<{ entries?: Record<string, Array<{ promotedAt?: string; adapterPath?: string }>> }>(
    username,
    ADAPTER_LINEAGE_FILE,
    { entries: {} },
    'state',
  )
  return {
    slots: state.slots ?? {},
    lineage: lineage.entries ?? {},
  }
}

function computeSlotReadiness(params: {
  slot: LoraTrainingSlot
  newSamples: number
  minimumNewSamples: number
  totalVerifiedSamples: number
  lastTrainedAt: string | null
  cooldownHours: number
  spend: MonthlySpendSummary
  trustLevel: string
  trustDecision: TrainingTrustDecision
  pendingApproval: PendingTrainingApproval | null
  serverlessConfigured: boolean
  r2Configured: boolean
  now: number
}): LoraSlotReadiness {
  const estimatedCostUsd = SLOT_ESTIMATED_COST_USD[params.slot]
  const blockers: string[] = []

  const lastMs = params.lastTrainedAt ? Date.parse(params.lastTrainedAt) : NaN
  const daysSinceLastTrain = Number.isFinite(lastMs)
    ? Number(Math.max(0, (params.now - lastMs) / 86_400_000).toFixed(1))
    : null
  const hoursSinceLastTrain = Number.isFinite(lastMs) ? (params.now - lastMs) / 3_600_000 : null
  const inCooldown = hoursSinceLastTrain !== null && hoursSinceLastTrain < params.cooldownHours

  if (!params.serverlessConfigured) blockers.push('RunPod Serverless endpoint not configured')
  if (!params.r2Configured) blockers.push('Cloudflare R2 / S3 presigned storage not configured')
  if (inCooldown) {
    const remainingHours = Math.ceil(params.cooldownHours - (hoursSinceLastTrain ?? 0))
    blockers.push(`Anti-overtraining cooldown active (${remainingHours}h remaining)`)
  }
  if (params.newSamples < params.minimumNewSamples) {
    blockers.push(`Need ${params.minimumNewSamples - params.newSamples} more verified samples (${params.newSamples}/${params.minimumNewSamples})`)
  }
  const overBudget = params.spend.remainingUsd < estimatedCostUsd || estimatedCostUsd > params.spend.maxRunCostUsd
  if (overBudget) {
    blockers.push(`Monthly RunPod budget remaining ($${params.spend.remainingUsd.toFixed(2)}) below est. run cost ($${estimatedCostUsd.toFixed(2)})`)
  }

  // Deterministic 0–100% readiness score: 70% data accumulation + 30% staleness past cooldown
  const dataRatio = Math.min(1, params.newSamples / Math.max(1, params.minimumNewSamples))
  const stalenessRatio = daysSinceLastTrain === null
    ? (params.newSamples > 0 ? 1 : 0)
    : Math.min(1, daysSinceLastTrain / Math.max(1, DEFAULT_STALE_DAYS))
  let readinessScore = Math.round(dataRatio * 70 + stalenessRatio * 30)
  if (inCooldown) readinessScore = Math.min(readinessScore, 45)
  if (params.newSamples < params.minimumNewSamples) readinessScore = Math.min(readinessScore, 85)
  if (overBudget) readinessScore = Math.min(readinessScore, 90)
  if (params.newSamples >= params.minimumNewSamples && !inCooldown && !overBudget) {
    readinessScore = Math.max(readinessScore, 95)
    if (daysSinceLastTrain === null || daysSinceLastTrain >= DEFAULT_STALE_DAYS) readinessScore = 100
  }

  let status: LoraReadinessStatus
  if (overBudget) {
    status = 'over_budget'
  } else if (params.pendingApproval) {
    status = 'awaiting_approval'
  } else if (params.newSamples >= params.minimumNewSamples && !inCooldown) {
    status = !params.serverlessConfigured || !params.r2Configured
      ? 'blocked'
      : (daysSinceLastTrain !== null && daysSinceLastTrain >= DEFAULT_STALE_DAYS ? 'stale' : 'ready')
  } else if (daysSinceLastTrain !== null && daysSinceLastTrain >= DEFAULT_STALE_DAYS && params.newSamples > 0) {
    status = 'stale'
  } else if (params.newSamples > 0) {
    status = 'accumulating'
  } else {
    status = 'fresh'
  }

  const ageLabel = daysSinceLastTrain === null ? 'no runs yet' : `${daysSinceLastTrain}d since last fit`
  const summary = status === 'ready' || status === 'stale'
    ? `${params.newSamples} verified samples ready (${ageLabel}, est. ~$${estimatedCostUsd.toFixed(2)})`
    : status === 'awaiting_approval'
      ? `Awaiting owner approval (${params.newSamples} samples, est. ~$${estimatedCostUsd.toFixed(2)})`
      : blockers[0] || `Fresh (${ageLabel})`

  return {
    slot: params.slot,
    label: SLOT_LABELS[params.slot],
    status,
    readinessScore,
    newSamples: params.newSamples,
    minimumNewSamples: params.minimumNewSamples,
    totalVerifiedSamples: params.totalVerifiedSamples,
    daysSinceLastTrain,
    cooldownHours: params.cooldownHours,
    lastTrainedAt: params.lastTrainedAt,
    estimatedCostUsd,
    trustLevel: params.trustLevel,
    trustDecision: params.trustDecision,
    pendingApproval: params.pendingApproval,
    blockers,
    summary,
  }
}

export function evaluateLoraTrainingOverview(
  username: string,
  options: { now?: number } = {},
): LoraTrainingOverview {
  const now = options.now ?? Date.now()
  const caps = readTrainingBudgetCaps(username)
  const spend = readMonthlyTrainingSpend(username, {
    now,
    monthlyCapUsd: caps.monthlyCapUsd,
    maxRunCostUsd: caps.maxRunCostUsd,
  })

  let trustLevel = 'supervised_auto'
  let yoloMode = false
  try {
    const rules = loadDecisionRules(username)
    trustLevel = rules.trustLevel || 'supervised_auto'
    yoloMode = Boolean(rules.yoloMode)
  } catch {
    // Fail closed to supervised_auto (requires approval) if rules unreadable.
  }
  const trustDecision = resolveTrainingTrustDecision(trustLevel, yoloMode)

  let runpodApiKey: string | null = null
  let serverlessEndpointId: string | null = null
  try {
    const rp = loadRunpodConfig(username)
    runpodApiKey = rp.apiKey
    serverlessEndpointId = rp.serverlessEndpointId ?? null
  } catch {
    // Non-fatal
  }
  const serverlessConfigured = Boolean(runpodApiKey && serverlessEndpointId)

  const s3Cfg = loadProfileS3Config(username)
  const r2Configured = Boolean(s3Cfg)

  let baseModel = 'unsloth/Qwen4-35B-A3B'
  try {
    const cfg = readProfileTrainingConfig(username) as { base_model?: string }
    if (cfg?.base_model) baseModel = cfg.base_model
  } catch {
    // Keep default
  }

  const pendingApprovals = listPendingTrainingApprovals(username)
  const pendingBySlot = new Map<LoraTrainingSlot, PendingTrainingApproval>()
  for (const item of pendingApprovals) pendingBySlot.set(item.slot, item)

  // 1) Persona metrics
  let personaTotal = 0
  let personaNew = 0
  let personaLastAt: string | null = null
  try {
    const history = readTrainingHistoryForUser(username)
    const lastCompleted = history.find(run => run.status === 'completed')
    personaLastAt = lastCompleted?.endTime ?? lastCompleted?.startTime ?? null
    const inspected = inspectTrainingDataset(username, now)
    personaTotal = inspected.trainableCuratedAt.length
    if (personaLastAt) {
      const cutoffMs = Date.parse(personaLastAt)
      personaNew = Number.isFinite(cutoffMs)
        ? inspected.trainableCuratedAt.filter(ts => {
            const parsed = Date.parse(ts)
            return Number.isFinite(parsed) && parsed > cutoffMs
          }).length
        : personaTotal
    } else {
      personaNew = personaTotal
    }
  } catch {
    // Profile may not have curated persona records yet.
  }

  // 2) Tool-Loop & Coding metrics
  const { slots: consolidationSlots, lineage } = readSlotConsolidationTimestamps(username)

  const toolLoopEpisodes = (() => {
    try { return readVerifiedToolLoopTrajectories(username) } catch { return [] }
  })()
  const toolLoopProcessed = new Set(consolidationSlots['tool-loop']?.processedSampleIds ?? [])
  const toolLoopNew = toolLoopEpisodes.filter(ep => !toolLoopProcessed.has(String((ep as { id?: string }).id ?? JSON.stringify(ep)))).length
  const toolLoopLastAt = lineage['tool-loop']?.at(-1)?.promotedAt ?? consolidationSlots['tool-loop']?.lastAttemptAt ?? null

  const codingEpisodes = (() => {
    try { return readVerifiedCodingTrajectories(username) } catch { return [] }
  })()
  const codingProcessed = new Set(consolidationSlots.coder?.processedSampleIds ?? [])
  const codingNew = codingEpisodes.filter(ep => !codingProcessed.has(ep.id)).length
  const codingLastAt = lineage.coder?.at(-1)?.promotedAt ?? consolidationSlots.coder?.lastAttemptAt ?? null

  const slots: Record<LoraTrainingSlot, LoraSlotReadiness> = {
    persona: computeSlotReadiness({
      slot: 'persona',
      newSamples: personaNew,
      minimumNewSamples: caps.minimumNewSamples,
      totalVerifiedSamples: personaTotal,
      lastTrainedAt: personaLastAt,
      cooldownHours: caps.cooldownHours,
      spend,
      trustLevel,
      trustDecision,
      pendingApproval: pendingBySlot.get('persona') ?? null,
      serverlessConfigured,
      r2Configured,
      now,
    }),
    'tool-loop': computeSlotReadiness({
      slot: 'tool-loop',
      newSamples: toolLoopNew,
      minimumNewSamples: caps.minimumNewSamples,
      totalVerifiedSamples: toolLoopEpisodes.length,
      lastTrainedAt: toolLoopLastAt,
      cooldownHours: caps.cooldownHours,
      spend,
      trustLevel,
      trustDecision,
      pendingApproval: pendingBySlot.get('tool-loop') ?? null,
      serverlessConfigured,
      r2Configured,
      now,
    }),
    coder: computeSlotReadiness({
      slot: 'coder',
      newSamples: codingNew,
      minimumNewSamples: caps.minimumNewSamples,
      totalVerifiedSamples: codingEpisodes.length,
      lastTrainedAt: codingLastAt,
      cooldownHours: caps.cooldownHours,
      spend,
      trustLevel,
      trustDecision,
      pendingApproval: pendingBySlot.get('coder') ?? null,
      serverlessConfigured,
      r2Configured,
      now,
    }),
  }

  const orderedSlots = Object.values(slots).sort((a, b) => b.readinessScore - a.readinessScore)
  const highestReadinessScore = orderedSlots[0]?.readinessScore ?? 0
  const readySlot = orderedSlots.find(s => s.status === 'ready' || s.status === 'stale' || s.status === 'awaiting_approval')

  return {
    evaluatedAt: new Date(now).toISOString(),
    baseModel,
    serverlessConfigured,
    serverlessEndpointId,
    r2Configured,
    r2Bucket: s3Cfg?.bucket ?? null,
    trustLevel,
    yoloMode,
    trustDecision,
    spend,
    slots,
    pendingApprovals,
    highestReadinessScore,
    recommendedSlot: readySlot?.slot ?? null,
  }
}

/**
 * Execute one incremental LoRA consolidation job on RunPod Serverless (Cached Model)
 * using short-lived Cloudflare R2 / S3 presigned URLs and strict spend/checksum accounting.
 */
export async function runServerlessLoraConsolidation(
  request: ServerlessLoraTrainRequest,
): Promise<ServerlessLoraTrainOutput> {
  const nowMs = (request.now ?? Date.now)()
  const runpodCfg = (!request.runpodApiKey || !request.serverlessEndpointId)
    ? loadRunpodConfig(request.username)
    : null
  const apiKey = request.runpodApiKey ?? runpodCfg?.apiKey ?? ''
  const endpointId = request.serverlessEndpointId ?? runpodCfg?.serverlessEndpointId ?? ''
  if (!apiKey || !endpointId) {
    throw new Error('RunPod API key and Serverless endpoint ID are required for serverless LoRA consolidation')
  }

  const s3Config = request.s3Config ?? loadProfileS3Config(request.username)
  if (!s3Config) {
    throw new Error('Cloudflare R2 / S3 storage must be configured before running serverless LoRA consolidation')
  }

  const spend = readMonthlyTrainingSpend(request.username, { now: nowMs })
  const estimatedCost = SLOT_ESTIMATED_COST_USD[request.slot]
  if (spend.remainingUsd < estimatedCost) {
    throw new Error(
      `Monthly RunPod training budget exhausted ($${spend.totalUsd.toFixed(2)} / $${spend.monthlyCapUsd.toFixed(2)} used)`,
    )
  }

  const uploadFn = request.uploadFile ?? uploadFileToS3
  const downloadFn = request.downloadFile ?? downloadFileFromS3
  const deleteFn = request.deleteObjects ?? deleteS3Objects
  const presignFn = request.presignUrl ?? createPresignedS3Url
  const runJobFn = request.runJob ?? runRunpodServerlessTrainingJob

  const jobPrefix = `mh-lora-jobs/${request.username}/${request.slot}/${request.runLabel}`
  const remoteKeysToCleanup: string[] = []
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mh-serverless-stage-${request.slot}-`))

  try {
    const datasetKey = `${jobPrefix}/development.jsonl`
    await uploadFn(request.datasetPath, datasetKey, s3Config, request.signal)
    remoteKeysToCleanup.push(datasetKey)
    const datasetUrl = presignFn(s3Config, datasetKey, 'GET', 7200)

    let evalDatasetUrl: string | undefined
    if (request.evalDatasetPath && fs.existsSync(request.evalDatasetPath)) {
      const evalKey = `${jobPrefix}/evaluation.jsonl`
      await uploadFn(request.evalDatasetPath, evalKey, s3Config, request.signal)
      remoteKeysToCleanup.push(evalKey)
      evalDatasetUrl = presignFn(s3Config, evalKey, 'GET', 7200)
    }

    let manifestUrl: string | undefined
    if (request.manifestPath && fs.existsSync(request.manifestPath)) {
      const manifestKey = `${jobPrefix}/manifest.json`
      await uploadFn(request.manifestPath, manifestKey, s3Config, request.signal)
      remoteKeysToCleanup.push(manifestKey)
      manifestUrl = presignFn(s3Config, manifestKey, 'GET', 7200)
    }

    let resumeAdapterUrl: string | undefined
    if (
      request.resumeAdapterDir
      && fs.existsSync(path.join(request.resumeAdapterDir, 'adapter_config.json'))
      && fs.existsSync(path.join(request.resumeAdapterDir, 'adapter_model.safetensors'))
    ) {
      const tarPath = path.join(tmpDir, 'resume-adapter.tar.gz')
      await execFileAsync('tar', [
        '-czf',
        tarPath,
        '-C',
        request.resumeAdapterDir,
        'adapter_config.json',
        'adapter_model.safetensors',
      ])
      const resumeKey = `${jobPrefix}/resume-adapter.tar.gz`
      await uploadFn(tarPath, resumeKey, s3Config, request.signal)
      remoteKeysToCleanup.push(resumeKey)
      resumeAdapterUrl = presignFn(s3Config, resumeKey, 'GET', 7200)
    }

    const outGgufKey = `${jobPrefix}/out/adapter.F16.gguf`
    const outArchiveKey = `${jobPrefix}/out/adapter-peft.tar.gz`
    remoteKeysToCleanup.push(outGgufKey, outArchiveKey)
    const uploadGgufUrl = presignFn(s3Config, outGgufKey, 'PUT', 7200)
    const uploadAdapterArchiveUrl = presignFn(s3Config, outArchiveKey, 'PUT', 7200)

    const slotDefaults = SLOT_DEFAULT_TRAINING_CONFIG[request.slot]
    const resolvedRank = request.trainingConfig?.loraRank ?? slotDefaults.loraRank
    const jobResult: RunpodServerlessTrainingJobResult = await runJobFn({
      apiKey,
      endpointId,
      input: {
        slot: request.slot,
        baseModel: request.baseModel,
        datasetUrl,
        ...(evalDatasetUrl ? { evalDatasetUrl } : {}),
        ...(manifestUrl ? { manifestUrl } : {}),
        ...(resumeAdapterUrl ? { resumeAdapterUrl } : {}),
        uploadGgufUrl,
        uploadAdapterArchiveUrl,
        trainingConfig: {
          maxSeqLength: slotDefaults.maxSeqLength,
          loraRank: resolvedRank,
          loraAlpha: resolvedRank,
          learningRate: resumeAdapterUrl ? 2.0e-5 : slotDefaults.learningRate,
          ...(request.trainingConfig ?? {}),
        },
      },
      executionTimeoutMs: 3_600_000,
      signal: request.signal,
    })

    recordMonthlyTrainingSpend(request.username, {
      slot: request.slot,
      timestamp: new Date((request.now ?? Date.now)()).toISOString(),
      jobId: jobResult.jobId,
      executionSeconds: Math.round(jobResult.executionTimeMs / 1000),
      costUsd: jobResult.estimatedCostUsd,
      status: 'completed',
    })

    // Stage downloaded candidate artifacts inside profile output/adapters/
    const stageRelDir = `serverless-${request.slot}-${request.runLabel}`
    const markerWrite = storageClient.writeSync({
      username: request.username,
      category: 'output',
      subcategory: 'adapters',
      relativePath: `${stageRelDir}/serverless-receipt.json`,
      data: `${JSON.stringify({ jobId: jobResult.jobId, output: jobResult.output, costUsd: jobResult.estimatedCostUsd }, null, 2)}\n`,
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!markerWrite.success || !markerWrite.path) {
      throw new Error(markerWrite.error || 'Failed to create candidate adapter staging directory')
    }
    const stageDir = path.dirname(markerWrite.path)
    const localGgufPath = path.join(stageDir, 'adapter.F16.gguf')
    const localArchivePath = path.join(stageDir, 'adapter-peft.tar.gz')
    const peftAdapterDir = path.join(stageDir, 'adapter')

    await downloadFn(outGgufKey, localGgufPath, s3Config, request.signal)
    await downloadFn(outArchiveKey, localArchivePath, s3Config, request.signal)

    const expectedGgufSha = typeof jobResult.output.ggufSha256 === 'string' ? jobResult.output.ggufSha256 : null
    const actualGgufSha = sha256FileSync(localGgufPath)
    if (expectedGgufSha && expectedGgufSha !== actualGgufSha) {
      throw new Error(`Downloaded GGUF SHA-256 mismatch: expected ${expectedGgufSha}, got ${actualGgufSha}`)
    }

    fs.mkdirSync(peftAdapterDir, { recursive: true, mode: 0o700 })
    await execFileAsync('tar', ['-xzf', localArchivePath, '-C', peftAdapterDir])

    return {
      adapterPath: localGgufPath,
      peftAdapterDir,
      baseModel: request.baseModel,
      jobId: jobResult.jobId,
      costUsd: jobResult.estimatedCostUsd,
      durationSeconds: typeof jobResult.output.durationSeconds === 'number'
        ? jobResult.output.durationSeconds
        : jobResult.executionTimeMs / 1000,
      trainLoss: typeof jobResult.output.trainLoss === 'number' ? jobResult.output.trainLoss : null,
      evalLoss: typeof jobResult.output.evalLoss === 'number' ? jobResult.output.evalLoss : null,
      ggufSha256: actualGgufSha,
      resumedFromAdapter: Boolean(jobResult.output.resumedFromAdapter),
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    if (remoteKeysToCleanup.length > 0) {
      await deleteFn(remoteKeysToCleanup, s3Config).catch(() => {})
    }
  }
}
