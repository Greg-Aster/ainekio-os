import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { extractVerifiedToolLoopTrajectories, readVerifiedToolLoopTrajectories } from './environment-training-bank.js'
import { harvestVerifiedCodingTrajectories, readVerifiedCodingTrajectories } from './coding-training-bank.js'
import { loadDecisionRules } from '../auth/identity.js'
import {
  DEFAULT_MAX_RUN_COST_USD,
  DEFAULT_MONTHLY_BUDGET_USD,
  readMonthlyTrainingSpend,
  requestTrainingApproval,
  resolveTrainingTrustDecision,
  runServerlessLoraConsolidation,
} from './lora-training-orchestrator.js'
import { readSleepRuntimeState } from '../settings/sleep-runtime.js'
import { ROOT } from '../storage/paths.js'
import { loadProfileS3Config } from '../storage/s3-upload.js'
import { storageClient } from '../storage/storage-client.js'
import { unloadLoadedLlamaCppModelsForLocalTraining } from '../providers/llama-cpp-training.js'
import { loadRunpodConfig } from './runpod-config.js'
import { listTrainingProcesses, listUnconfirmedTrainingCleanup } from './training-process.js'
import { parseTimestampMs, readAutomaticTrainingConfig } from './training-automation-config.js'
import {
  CODING_V1_PEFT_DIR,
  DEFAULT_CODING_ANCHOR_PATH,
  DEFAULT_TOOL_LOOP_ANCHOR_PATH,
  buildAnchorMixedDataset,
  readAdapterLineage,
  readSpecialistConsolidationState,
  verifyImmutableBenchmarkIntegrity,
  writeSpecialistConsolidationState,
  type SleepSpecialistConsolidationDependencies,
  type SpecialistConsolidationRecord,
  type SpecialistEvaluationMetrics,
  type SpecialistTrainingJobOutput,
} from './training-automation-lineage.js'
import {
  evaluatePostWakeCanaryAndRollback,
  promoteSleepSpecialistLoraCandidate,
  readJsonlLinesBounded,
  readPendingCanaryFile,
  sampleIdentifierForLine,
} from './training-automation-canary.js'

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
      const v1AdapterDir = CODING_V1_PEFT_DIR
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
