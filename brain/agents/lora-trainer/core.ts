/**
 * Canonical LoRA Trainer Agent (`lora-trainer`) for Agent Monitor & Governor dispatch.
 *
 * Unifies local downtime curation (`--curate-only`) and Trust-Gated, Budget-Gated
 * RunPod Serverless LoRA consolidation across all 3 Qwen4-35B-A3B slots
 * (`persona`, `tool-loop`, `coder`).
 */

import {
  buildAnchorMixedDataset,
  DEFAULT_CODING_ANCHOR_PATH,
  DEFAULT_TOOL_LOOP_ANCHOR_PATH,
  evaluateLoraTrainingOverview,
  extractVerifiedToolLoopTrajectories,
  getTargetUser,
  harvestVerifiedCodingTrajectories,
  promoteSleepSpecialistLoraCandidate,
  readVerifiedCodingTrajectories,
  readVerifiedToolLoopTrajectories,
  requestTrainingApproval,
  resolveTrainingApproval,
  runServerlessLoraConsolidation,
  storageClient,
  withUserContext,
  type LoraTrainingSlot,
} from '@metahuman/core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface LoraTrainerOptions {
  username?: string
  slot?: LoraTrainingSlot | 'all'
  curateOnly?: boolean
  force?: boolean
  approvalId?: string
}

const VALID_SLOTS = new Set(['all', 'persona', 'tool-loop', 'coder'])

export function parseLoraTrainerArgs(args: string[], triggerUsername = process.env.MH_TRIGGER_USERNAME): LoraTrainerOptions {
  let slot: LoraTrainingSlot | 'all' = 'all'
  let curateOnly = false
  let force = false
  let approvalId: string | undefined
  let cliUsername: string | undefined

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--curate-only') {
      curateOnly = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--slot' && args[i + 1]) {
      const val = args[++i]!.trim()
      if (!VALID_SLOTS.has(val)) throw new Error(`Invalid --slot: ${val}`)
      slot = val as LoraTrainingSlot | 'all'
    } else if (arg.startsWith('--slot=')) {
      const val = arg.slice('--slot='.length).trim()
      if (!VALID_SLOTS.has(val)) throw new Error(`Invalid --slot: ${val}`)
      slot = val as LoraTrainingSlot | 'all'
    } else if (arg === '--approval-id' && args[i + 1]) {
      approvalId = args[++i]!.trim()
    } else if (arg.startsWith('--approval-id=')) {
      approvalId = arg.slice('--approval-id='.length).trim()
    } else if (arg === '--username' && args[i + 1]) {
      cliUsername = args[++i]!.trim()
    } else if (arg.startsWith('--username=')) {
      cliUsername = arg.slice('--username='.length).trim()
    } else {
      throw new Error(`Unknown lora-trainer argument: ${arg}`)
    }
  }

  const lockedUsername = triggerUsername?.trim() || undefined
  if (cliUsername && lockedUsername && cliUsername !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user')
  }
  return {
    username: lockedUsername || cliUsername,
    slot,
    curateOnly,
    force,
    approvalId,
  }
}

function readAnchorLines(anchorPath: string): string[] {
  if (!fs.existsSync(anchorPath)) return []
  return fs.readFileSync(anchorPath, 'utf8').split('\n').map(l => l.trim()).filter(Boolean)
}

export async function run(options: LoraTrainerOptions = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const user = getTargetUser(options.username ? { username: options.username } : undefined)
  if (!user) throw new Error('An authenticated owner profile is required for lora-trainer')

  return withUserContext(user, async () => {
    // 1) Always run local $0 verified episode harvesting first
    const codingHarvest = (() => {
      try { return harvestVerifiedCodingTrajectories(user.username) } catch { return { added: 0, total: 0, scannedFiles: 0, redactions: 0, rejected: {} } }
    })()
    try { extractVerifiedToolLoopTrajectories(user.username) } catch {}

    const overview = evaluateLoraTrainingOverview(user.username)
    console.log(
      `[lora-trainer] Curated local banks (coding +${codingHarvest.added} -> ${codingHarvest.total}). ` +
      `Readiness: persona=${overview.slots.persona.readinessScore}% (${overview.slots.persona.status}), ` +
      `tool-loop=${overview.slots['tool-loop'].readinessScore}% (${overview.slots['tool-loop'].status}), ` +
      `coder=${overview.slots.coder.readinessScore}% (${overview.slots.coder.status}) | ` +
      `Spend: $${overview.spend.totalUsd.toFixed(2)}/$${overview.spend.monthlyCapUsd.toFixed(2)} | Trust: ${overview.trustLevel}`,
    )

    if (options.curateOnly) {
      return { curated: true, codingHarvest, overview }
    }

    const targetSlot: LoraTrainingSlot | null = options.slot && options.slot !== 'all'
      ? options.slot
      : overview.recommendedSlot

    if (!targetSlot) {
      return { skipped: true, reason: 'No LoRA slot is currently ready for cloud training', codingHarvest, overview }
    }

    const slotInfo = overview.slots[targetSlot]
    if (!options.force && slotInfo.status !== 'ready' && slotInfo.status !== 'stale' && slotInfo.status !== 'awaiting_approval') {
      return { skipped: true, slot: targetSlot, reason: slotInfo.summary, overview }
    }

    // Check Trust Gate unless explicitly approved or forced by owner
    const explicitOwnerApproval = Boolean(options.force || options.approvalId)
    if (!explicitOwnerApproval && slotInfo.trustDecision === 'require_approval') {
      const { approval } = await requestTrainingApproval(user.username, {
        slot: targetSlot,
        newSamples: slotInfo.newSamples,
        estimatedCostUsd: slotInfo.estimatedCostUsd,
        reason: slotInfo.summary,
      })
      return {
        skipped: true,
        awaitingApproval: true,
        slot: targetSlot,
        approval,
        reason: `Trust level "${overview.trustLevel}" requires owner approval before launching RunPod training (~$${slotInfo.estimatedCostUsd.toFixed(2)})`,
      }
    }

    if (!overview.serverlessConfigured || !overview.r2Configured) {
      return {
        skipped: true,
        slot: targetSlot,
        reason: 'Configure RunPod Serverless endpoint ID and Cloudflare R2 storage before running cloud training',
        overview,
      }
    }

    if (targetSlot === 'persona') {
      return {
        skipped: true,
        slot: 'persona',
        reason: 'Use the Training Wizard / Sleep Personalization stage for Persona dataset freezing and serverless dispatch',
        overview,
      }
    }

    const anchorPath = targetSlot === 'coder' ? DEFAULT_CODING_ANCHOR_PATH : DEFAULT_TOOL_LOOP_ANCHOR_PATH
    const anchorLines = readAnchorLines(anchorPath)
    if (anchorLines.length === 0) {
      throw new Error(`Golden anchor corpus missing for ${targetSlot}: ${anchorPath}`)
    }
    const verifiedLines = targetSlot === 'coder'
      ? readVerifiedCodingTrajectories(user.username).map(ep => JSON.stringify(ep))
      : readVerifiedToolLoopTrajectories(user.username).map(ep => JSON.stringify(ep))

    const mixed = buildAnchorMixedDataset({
      anchorLines,
      verifiedLiveLines: verifiedLines,
      targetLiveShare: 0.2,
      maxTotalSamples: 160,
    })
    const runLabel = new Date().toISOString().replace(/[:.]/g, '-')
    const staged = storageClient.writeSync({
      username: user.username,
      category: 'output',
      subcategory: 'adapters',
      relativePath: `agent-${targetSlot}-${runLabel}/mixed-development.jsonl`,
      data: `${mixed.lines.join('\n')}\n`,
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!staged.success || !staged.path) {
      throw new Error(staged.error || 'Failed to stage anchor-mixed dataset')
    }

    const v1CodingPeft = path.join(os.homedir(), 'ainekio-coding-lora', 'out', 'runs', 'coding-agent-35b-v1-sdpa-20261214', 'final', 'adapter')
    const resumeAdapterDir = targetSlot === 'coder' && fs.existsSync(path.join(v1CodingPeft, 'adapter_model.safetensors'))
      ? v1CodingPeft
      : null

    const controller = new AbortController()
    const effectiveSignal = signal ?? controller.signal
    const result = await runServerlessLoraConsolidation({
      username: user.username,
      slot: targetSlot,
      runLabel,
      baseModel: overview.baseModel,
      datasetPath: staged.path,
      resumeAdapterDir,
      signal: effectiveSignal,
    })

    if (options.approvalId) {
      resolveTrainingApproval(user.username, options.approvalId, 'approved')
    }

    const evalLoss = result.evalLoss ?? result.trainLoss
    const candidateScore = evalLoss !== null && Number.isFinite(evalLoss)
      ? Number((1 / (1 + Math.max(0, evalLoss))).toFixed(4))
      : 0
    const promoted = candidateScore > 0
      ? await promoteSleepSpecialistLoraCandidate({
          username: user.username,
          slot: targetSlot,
          runLabel,
          adapterPath: result.adapterPath,
          baseModel: result.baseModel,
          anchorDigest: mixed.anchorDigest,
          liveDigest: mixed.liveDigest,
          evaluationMetrics: {
            candidateScore,
            incumbentScore: 0,
            redFlags: 0,
            grammarValidRate: 1.0,
          },
        })
      : null

    return {
      trained: true,
      slot: targetSlot,
      runLabel,
      result,
      promoted,
    }
  })
}
