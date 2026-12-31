import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readSleepRuntimeState } from '../settings/sleep-runtime.js'
import { invalidateModelCache, loadModelRegistry } from '../models/model-resolver.js'
import {
  applyPersonaLoraRoleMappings,
  getPersonaLoraLifecycleState,
  isPersonaPromptInjectionEnabled,
  rollbackPersonaLoraRoleMappings,
} from '../persona/persona-lora-lifecycle.js'
import { storageClient } from '../storage/storage-client.js'
import { STAGE3_PERSONA_GRADUATION_MIN_SAMPLES } from './training-config.js'
import type { TrainingCandidateReview } from './training-schema.js'
import { launchTrainingJob, waitForTrainingJob } from './training-launch.js'
import {
  MIN_LOCAL_TRAINING_CUDA0_FREE_MIB,
  defaultQueryCuda0FreeVramMiB,
  unloadLoadedLlamaCppModelsForLocalTraining,
  waitForLlamaCppCuda0Release,
  warmLlamaCppModelAfterLocalTraining,
  type Cuda0FreeVramQuery,
  type FetchLike,
} from '../providers/llama-cpp-training.js'
import {
  automaticTrainingLaunchRequest,
  automaticTrainingRuntimeInputs,
  evaluateAutomaticTrainingReadiness,
} from './training-automation-config.js'
import {
  LLAMA_CPP_USER_SERVICE,
  RUN_LABEL_PATTERN,
  defaultSystemctlRunner,
  isProfilePersonaAdapterPath,
  llamaPersonaModelId,
  mapCandidateBaseModelToLlamaPreset,
  normalizePosixPath,
  resolveBaseLlamaModel,
  updateLlamaCppModelsIni,
  type SystemctlRunner,
} from './training-automation-llama-ini.js'
import { recordAdapterLineageEntry } from './training-automation-lineage.js'

export interface PromoteSleepPersonaLoraDependencies {
  modelsIniPath?: string
  systemctl?: SystemctlRunner
  now?: () => number
  minimumGraduationSamples?: number
  behavioralCases?: TrainingCandidateReview['cases']
}

export type SleepPersonaLoraPromotionResult =
  | { trained: true; runLabel: string; activation: 'quality-gate-rejected'; reason?: string }
  | { trained: true; runLabel: string; activation: 'review-required'; reason: string }
  | { trained: true; runLabel: string; activation: 'activated'; personaPromptInjection: false }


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

  const registry = loadModelRegistry(true, username)
  const isInitialStage3Graduation = isPersonaPromptInjectionEnabled(username)
    && registry.globalSettings?.includePersonaSummary !== false
  const recordedTrainingSamples = typeof result.trainingSamples === 'number' && Number.isFinite(result.trainingSamples)
    ? result.trainingSamples
    : typeof run.trainingSamples === 'number' && Number.isFinite(run.trainingSamples)
      ? run.trainingSamples
      : 0
  const minGraduationSamples = dependencies.minimumGraduationSamples ?? STAGE3_PERSONA_GRADUATION_MIN_SAMPLES
  if (isInitialStage3Graduation && recordedTrainingSamples < minGraduationSamples) {
    return {
      trained: true,
      runLabel,
      activation: 'review-required',
      reason: `Stage-3 Persona LoRA graduation requires at least ${minGraduationSamples} verified training samples (recorded ${recordedTrainingSamples})`,
    }
  }

  const existingReviewRead = storageClient.readSync({
    username,
    category: 'output',
    subcategory: 'adapters',
    relativePath: `${dateSegment}/${runLabel}/review.json`,
    encoding: 'utf8',
  })
  let existingCases: TrainingCandidateReview['cases'] = []
  if (existingReviewRead.success && typeof existingReviewRead.data === 'string') {
    try {
      const parsedReview = JSON.parse(existingReviewRead.data) as { cases?: unknown }
      if (Array.isArray(parsedReview?.cases)) {
        existingCases = parsedReview.cases as TrainingCandidateReview['cases']
      }
    } catch {
      // Fall back to empty cases.
    }
  }
  const resultCases = Array.isArray((result as { cases?: unknown }).cases)
    ? ((result as { cases: TrainingCandidateReview['cases'] }).cases)
    : Array.isArray((run as { cases?: unknown }).cases)
      ? ((run as { cases: TrainingCandidateReview['cases'] }).cases)
      : []
  const behavioralCases = dependencies.behavioralCases
    ?? (existingCases.length > 0 ? existingCases : resultCases)
  if (!Array.isArray(behavioralCases) || behavioralCases.length === 0) {
    return {
      trained: true,
      runLabel,
      activation: 'review-required',
      reason: 'Stage-3 Persona LoRA promotion blocked: behavioral tool-loop evaluation cases cannot be empty',
    }
  }

  const rawAdapterGgufPath = path.join(candidateDirectory, 'adapter.gguf')
  if (!fs.existsSync(rawAdapterGgufPath) || !fs.statSync(rawAdapterGgufPath).isFile()) {
    throw new Error(`Candidate GGUF adapter not found: ${rawAdapterGgufPath}`)
  }
  const adapterGgufPath = fs.realpathSync(rawAdapterGgufPath)

  const nowIso = new Date((dependencies.now ?? Date.now)()).toISOString()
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
    cases: behavioralCases,
    decision: 'accepted' as const,
    notes: 'Automatically verified by Sleep independent held-out loss and behavioral tool-loop evaluation quality gate.',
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

  applyPersonaLoraRoleMappings({
    registry,
    personaModelId,
    adapterGgufPath,
    llamaModelName,
    runLabel,
    activatedAt: nowIso,
    profileAdaptersRoots,
  })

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

