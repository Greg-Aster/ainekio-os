import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  getProfilePaths, listUsers, readEnvironmentTrainingBank, readEnvironmentTrainingReviews,
  validateEnvironmentSelectorOutput, loadRunpodConfig,
} from '@metahuman/core'
import { isPlanningDelegation, parseEnvironmentIntentRouting } from '@metahuman/core/nodes'

import {
  ACTION_SELECTOR_DIRECTORY,
  REPOSITORY_ROOT,
  assertContainedPath,
  loadPriorEvaluationEvidence,
  runChildProcess,
  sha256,
  withProcessAbortSignal,
} from './corpus.js'
import {
  DEVELOPMENT_FOLD_COUNT,
  DEVELOPMENT_MANIFEST_PATH,
  DEVELOPMENT_RECORDS_PATH,
  REGRESSION_CASES,
  buildDevelopmentManifest,
  buildDevelopmentRecords,
  validateDevelopmentRecords,
  type ActionSelectorTrainingRecord,
} from './generate-training-data.js'
import { DEVELOPMENT_CASES, EVALUATION_CASES } from './generate-training-data.js'
import type { Specialist } from './development-cases.js'
import {
  buildTriageRecords,
  parseSlimTriageOutput,
  validateTriageRecords,
  type TriageTrainingRecord,
} from './triage-contract.js'
import { runRemoteTraining } from '../personalization/lora-trainer.js'

type TrainingSpecialist = Specialist | 'triage'

const CONFIG_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'training-qwen3.5-0.8b.json')
const TRAINER_PATH = resolve(REPOSITORY_ROOT, 'docker/runpod-trainer/train_unsloth.py')
const PYTHON_PATH = resolve(REPOSITORY_ROOT, 'venv/bin/python')
const OUTPUT_ROOT = resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training')

interface TrainingOptions {
  outputPath: string
  baseModel?: string
  specialist: TrainingSpecialist
  folds: number[]
  finalFromPath?: string
  selectionReportPath?: string
  dryRun: boolean
  promptDistill: boolean
  reviewedDataPath?: string
  reuseSettingsFromPath?: string
  remoteProfile?: string
  remoteMaxHourly?: number
  remoteMaxTotal?: number
  epochsOverride?: number
  loraRankOverride?: number
  loraAlphaOverride?: number
  learningRateOverride?: number
  batchSizeOverride?: number
  gradAccumOverride?: number
}

interface TrainingConfig {
  owner?: string
  base_model?: string
  require_exact_messages?: boolean
  train_on_responses_only?: boolean
  development_fold_count?: number
  num_train_epochs?: number
  [key: string]: unknown
}

interface DevelopmentSelectionReport {
  owner?: string
  specialist?: TrainingSpecialist
  split?: string
  checkpointPolicy?: 'best-loss' | 'epoch-1' | 'epoch-2' | 'final-epoch'
  priorHeldOutUsed?: boolean
  aggregate?: {
    total?: number
    exactRouting?: { count?: number; rate?: number }
    unsafeActionAuthorityErrors?: number
    missedPhysicalActions?: number
    wrongPhysicalActions?: number
    unnecessaryCaptures?: number
  }
}

interface FoldProvenance {
  owner?: string
  baseModel?: string
  fold?: number
  validationRecordCount?: number
  developmentDatasetDigest?: string
  priorHeldOutDigest?: string
  priorHeldOutUsed?: boolean
}

function parseBoundedInteger(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`)
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

function parsePositiveFiniteNumber(raw: string, flag: string, maxExclusive?: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0 || (maxExclusive !== undefined && parsed >= maxExclusive)) {
    const bound = maxExclusive !== undefined ? ` strictly between 0 and ${maxExclusive}` : ' greater than 0'
    throw new Error(`${flag} must be a finite number${bound}`)
  }
  return parsed
}

function parseOptions(arguments_: string[]): TrainingOptions {
  const options: TrainingOptions = {
    outputPath: '',
    specialist: 'intent',
    folds: [...Array(DEVELOPMENT_FOLD_COUNT).keys()],
    dryRun: false,
    promptDistill: false,
  }
  let selectedFold = false
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    const value = arguments_[index + 1]
    if (argument === '--') continue
    if (argument === '--specialist' && (value === 'intent' || value === 'task' || value === 'triage')) {
      options.specialist = value
      index += 1
    } else if (argument === '--base-model' && ['unsloth/Qwen3.5-0.8B', 'unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B'].includes(value)) {
      options.baseModel = value
      index += 1
    } else if (argument === '--dry-run') {
      options.dryRun = true
    } else if (argument === '--prompt-distill') {
      options.promptDistill = true
    } else if (argument === '--epochs' && value) {
      options.epochsOverride = parseBoundedInteger(value, '--epochs', 1, 100)
      index += 1
    } else if (argument === '--lora-rank' && value) {
      options.loraRankOverride = parseBoundedInteger(value, '--lora-rank', 1, 512)
      index += 1
    } else if (argument === '--lora-alpha' && value) {
      options.loraAlphaOverride = parseBoundedInteger(value, '--lora-alpha', 1, 2048)
      index += 1
    } else if (argument === '--learning-rate' && value) {
      options.learningRateOverride = parsePositiveFiniteNumber(value, '--learning-rate', 1)
      index += 1
    } else if (argument === '--batch-size' && value) {
      options.batchSizeOverride = parseBoundedInteger(value, '--batch-size', 1, 256)
      index += 1
    } else if (argument === '--grad-accum' && value) {
      options.gradAccumOverride = parseBoundedInteger(value, '--grad-accum', 1, 1024)
      index += 1
    } else if (argument === '--output' && value) {
      options.outputPath = resolve(value)
      index += 1
    } else if (argument === '--final-from' && value) {
      options.finalFromPath = resolve(value)
      index += 1
    } else if (argument === '--selection-report' && value) {
      options.selectionReportPath = resolve(value)
      index += 1
    } else if (argument === '--reviewed-data' && value) {
      options.reviewedDataPath = resolve(value)
      index += 1
    } else if (argument === '--reuse-settings-from' && value) {
      options.reuseSettingsFromPath = resolve(value)
      index += 1
    } else if (argument === '--remote-profile' && value) {
      options.remoteProfile = value
      index += 1
    } else if (argument === '--remote-max-hourly' && value) {
      options.remoteMaxHourly = parsePositiveFiniteNumber(value, '--remote-max-hourly')
      index += 1
    } else if (argument === '--remote-max-total' && value) {
      options.remoteMaxTotal = parsePositiveFiniteNumber(value, '--remote-max-total')
      index += 1
    } else if (argument === '--fold' && value) {
      const fold = parseBoundedInteger(value, '--fold', 0, DEVELOPMENT_FOLD_COUNT - 1)
      options.folds = [fold]
      selectedFold = true
      index += 1
    } else {
      throw new Error(`Unknown or incomplete argument: ${argument}`)
    }
  }
  const baseLabel = options.baseModel?.split('Qwen3.5-')[1]?.toLowerCase()
  options.outputPath ||= resolve(OUTPUT_ROOT, `${options.specialist}-${baseLabel && baseLabel !== '0.8b' ? `${baseLabel}-` : ''}${options.reviewedDataPath ? 'reviewed' : 'cv'}-001`)
  if (Boolean(options.finalFromPath) !== Boolean(options.selectionReportPath)) {
    throw new Error('--final-from and --selection-report are required together')
  }
  if (options.finalFromPath && selectedFold) {
    throw new Error('--final-from and --fold cannot be combined')
  }
  if (options.reviewedDataPath && (options.finalFromPath || selectedFold)) {
    throw new Error('--reviewed-data cannot be combined with --final-from or --fold')
  }
  if (options.reuseSettingsFromPath && (options.finalFromPath || options.reviewedDataPath || selectedFold)) {
    throw new Error('--reuse-settings-from cannot be combined with --final-from, --reviewed-data or --fold')
  }
  const hasHyperparameterOverrides = [
    options.epochsOverride,
    options.loraRankOverride,
    options.loraAlphaOverride,
    options.learningRateOverride,
    options.batchSizeOverride,
    options.gradAccumOverride,
  ].some(value => value !== undefined)
  if (hasHyperparameterOverrides && !options.reuseSettingsFromPath) {
    throw new Error('Hyperparameter override flags (--epochs, --lora-rank, --lora-alpha, --learning-rate, --batch-size, --grad-accum) require --reuse-settings-from')
  }
  if (options.remoteProfile && (!options.reuseSettingsFromPath
    || ![options.remoteMaxHourly, options.remoteMaxTotal].every(n => typeof n === 'number' && Number.isFinite(n) && n > 0))) {
    throw new Error('Remote specialist training requires one reused-settings fit and explicit positive hourly/total budgets')
  }
  return options
}

interface ReviewedTrainingRecord {
  system: string
  user: string
  output: string
  metadata: {
    recordId: string
    sourceCaseId: string
    specialist: TrainingSpecialist
    sourceSplit: string
    sourceDigest: string
    reviewedAt: string
    reviewDecision: string
    outputContract?: 'slim-triage-v1'
  }
}

function isSlimTriagePayload(record: ReviewedTrainingRecord): boolean {
  if (record.metadata?.outputContract === 'slim-triage-v1' || record.metadata?.specialist === 'triage') {
    return true
  }
  try {
    const parsed = JSON.parse(record.output)
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'route' in parsed)
  } catch {
    return false
  }
}

async function trainReviewedAdapter(options: TrainingOptions, config: TrainingConfig, signal?: AbortSignal): Promise<void> {
  const allowedBasenames = options.specialist === 'triage'
    ? new Set(['triage.jsonl', 'intent.jsonl'])
    : new Set([`${options.specialist}.jsonl`])
  const realReviewedPath = await realpath(options.reviewedDataPath!)
  let owner: ReturnType<typeof listUsers>[number] | undefined
  let ownerReviewedDir = ''
  for (const user of listUsers()) {
    const reviewedDir = resolve(getProfilePaths(user.username).out, 'environment-action-selector', 'reviewed')
    if (!allowedBasenames.has(basename(options.reviewedDataPath!))) continue
    const expectedLexical = resolve(reviewedDir, basename(options.reviewedDataPath!))
    if (options.reviewedDataPath !== expectedLexical) continue
    const realReviewedDir = await realpath(reviewedDir)
    if (realReviewedPath === resolve(realReviewedDir, basename(options.reviewedDataPath!))) {
      owner = user
      ownerReviewedDir = realReviewedDir
      break
    }
  }
  if (!owner) throw new Error('Reviewed data must be an intent/task/triage export from a registered profile')
  const candidates = new Map(readEnvironmentTrainingBank(owner.username).candidates.map(candidate => [candidate.id, candidate]))
  const reviews = new Map(readEnvironmentTrainingReviews(owner.username).reviews.map(review => [review.candidateId, review]))
  const content = await readFile(realReviewedPath, 'utf8')
  const records = content.trim().split('\n').filter(Boolean)
    .map((line, index) => {
      try { return JSON.parse(line) as ReviewedTrainingRecord }
      catch (error) { throw new Error(`Reviewed data line ${index + 1}: ${String(error)}`) }
    })
  if (!records.length) throw new Error('Reviewed training data is empty')
  const { lock } = await loadPriorEvaluationEvidence()
  const seen = new Set<string>()
  const expectedCandidateSpecialist: Specialist = options.specialist === 'task' ? 'task' : 'intent'
  let sawSlimTriage = false
  let sawLegacyIntent = false
  for (const [index, record] of records.entries()) {
    const label = `Reviewed data line ${index + 1}`
    const metadata = record.metadata
    const specialistMatches = options.specialist === 'triage'
      ? (metadata?.specialist === 'triage' || metadata?.specialist === 'intent')
      : metadata?.specialist === options.specialist
    if (!record.system?.trim() || !record.user?.trim() || !record.output?.trim()
      || !metadata || !/^[a-f0-9]{32}$/.test(metadata.recordId)
      || !/^[a-f0-9]{64}$/.test(metadata.sourceDigest)
      || !metadata.sourceCaseId?.trim() || !metadata.reviewedAt?.trim()
      || !specialistMatches || metadata.sourceSplit !== 'development'
      || !['accept', 'correct'].includes(metadata.reviewDecision)) {
      throw new Error(`${label}: incomplete or mismatched approved-review record`)
    }
    if (seen.has(metadata.recordId)) throw new Error(`${label}: duplicate candidate`)
    seen.add(metadata.recordId)
    const candidate = candidates.get(metadata.recordId)
    const review = reviews.get(metadata.recordId)
    if (!candidate || !review || candidate.specialist !== expectedCandidateSpecialist
      || candidate.sourceDigest !== metadata.sourceDigest || review.sourceDigest !== metadata.sourceDigest
      || review.decision !== metadata.reviewDecision || review.reviewedAt !== metadata.reviewedAt
      || record.system !== candidate.system || record.user !== candidate.user
      || metadata.sourceCaseId !== candidate.executionId
      || record.output !== (review.decision === 'correct' ? review.correctedOutput : candidate.observedOutput)) {
      throw new Error(`${label}: record does not match its saved candidate and human review`)
    }
    if (lock.caseIds.includes(metadata.sourceCaseId)
      || EVALUATION_CASES.some(source => source.id === metadata.sourceCaseId)) {
      throw new Error(`${label}: frozen evaluation source`)
    }
    if (options.specialist === 'triage') {
      try { parseSlimTriageOutput(record.output) }
      catch (error) { throw new Error(`${label}: invalid slim-triage output: ${String(error)}`) }
      sawSlimTriage = true
    } else if (options.specialist === 'intent') {
      if (isSlimTriagePayload(record)) {
        try { parseSlimTriageOutput(record.output) }
        catch (error) { throw new Error(`${label}: invalid slim-triage output: ${String(error)}`) }
        sawSlimTriage = true
      } else {
        try { parseEnvironmentIntentRouting(record.output) }
        catch (error) { throw new Error(`${label}: invalid intent output: ${String(error)}`) }
        sawLegacyIntent = true
      }
    } else {
      const parsed = JSON.parse(record.output)
      if (!isPlanningDelegation(parsed)) {
        const envelope = JSON.parse(record.user)
        const result = validateEnvironmentSelectorOutput(record.output,
          envelope.currentEnvironment?.sessionId, envelope.activeExecutions ?? [], false)
        if (!result.valid) throw new Error(`${label}: invalid task output: ${result.errors.join('; ')}`)
      }
    }
  }
  if (sawSlimTriage && sawLegacyIntent) {
    throw new Error('Reviewed intent training data mixes slim-triage-v1 and legacy intent records')
  }
  const reviewedConfig: TrainingConfig = sawSlimTriage
    ? { ...config, generation_max_new_tokens: 128, outputContract: 'slim-triage-v1' }
    : config
  const runRoot = await assertContainedPath(resolve(options.outputPath, 'reviewed'), options.outputPath, 'Reviewed run directory')
  const configPath = resolve(runRoot, 'training-config.json')
  const provenancePath = resolve(runRoot, 'run-provenance.json')
  const adapterPath = resolve(runRoot, 'adapter')
  console.log(`Reviewed ${options.specialist}${sawSlimTriage ? ' (slim-triage-v1)' : ''} adapter: ${records.length} approved records`)
  console.log(`Frozen evaluation content not loaded; one-shot digest ${lock.digest}`)
  if (options.dryRun) return
  await mkdir(options.outputPath, { recursive: true, mode: 0o700 })
  await chmod(options.outputPath, 0o700)
  await mkdir(runRoot, { recursive: true, mode: 0o700 })
  await chmod(runRoot, 0o700)
  await Promise.all([
    writeFile(configPath, `${JSON.stringify(reviewedConfig, null, 2)}\n`, { mode: 0o600 }),
    writeFile(provenancePath, `${JSON.stringify({
      version: 1, owner: 'environment-action-selector', mode: 'reviewed-training',
      specialist: options.specialist, baseModel: reviewedConfig.base_model,
      ...(sawSlimTriage ? { outputContract: 'slim-triage-v1' } : {}),
      trainingRecords: records.length, trainingSourceCases: new Set(records.map(record => record.metadata.sourceCaseId)).size,
      reviewedDataDigest: sha256(records), priorHeldOutDigest: lock.digest, priorHeldOutUsed: false,
      sourcePath: realReviewedPath,
    }, null, 2)}\n`, { mode: 0o600 }),
  ])
  await Promise.all([chmod(configPath, 0o600), chmod(provenancePath, 0o600)])

  // Stage private profile turns strictly inside an ephemeral 0o700 profile-owned
  // directory with 0o600 files and remove them unconditionally in finally.
  const stagingDir = await mkdtemp(resolve(ownerReviewedDir, '.staging-'))
  try {
    await chmod(stagingDir, 0o700)
    const stagedTrainingPath = resolve(stagingDir, 'training.jsonl')
    await writeFile(stagedTrainingPath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`, { mode: 0o600 })
    await chmod(stagedTrainingPath, 0o600)
    await runTrainer('reviewed adapter', stagedTrainingPath, undefined, configPath, adapterPath, options, signal)
  } finally {
    await rm(stagingDir, { recursive: true, force: true })
  }
  console.log(`Reviewed action-selector adapter complete under ${runRoot}`)
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

async function runTrainer(
  label: string,
  trainingPath: string,
  validationPath: string | undefined,
  configPath: string,
  adapterPath: string,
  options?: TrainingOptions,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  try {
    await access(resolve(adapterPath, 'adapter_config.json'))
    throw new Error(`${label}: adapter already exists at ${adapterPath}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (options?.remoteProfile) {
    const finalRoot = resolve(adapterPath, '..')
    await mkdir(finalRoot, { recursive: true, mode: 0o700 })
    await chmod(finalRoot, 0o700)
    const config = await readJson<TrainingConfig>(configPath)
    // The 9B weights and configured trainer image need the template's larger
    // storage footprint; retain the existing small-specialist allocation.
    const storage = config.base_model === 'unsloth/Qwen3.5-9B'
      ? { volumeInGb: 100, containerDiskInGb: 100 }
      : { volumeInGb: 20, containerDiskInGb: 40 }
    const provenancePath = resolve(finalRoot, 'run-provenance.json')
    const provenance = await readJson<{ trainingRecords: number }>(provenancePath)
    const runLabel = `${options.specialist}-${new Date().toISOString().replace(/[^0-9A-Za-z_-]/g, '-')}`
    const remote = await runRemoteTraining({
      DATE_STR: new Date().toISOString().slice(0, 10), RUN_LABEL: runLabel,
      WORK_LOCAL: finalRoot, OUT_ROOT: options.outputPath, FINAL_ADAPTER_DIR: adapterPath,
      RAW_DATA_FILE: trainingPath, CLEAN_DATA_FILE: trainingPath, EVAL_DATA_FILE: '',
      DATASET_MANIFEST_FILE: provenancePath, CONFIG_FILE: configPath,
      SUMMARY_FILE: resolve(finalRoot, 'remote-training-summary.json'),
      samples_used: provenance.trainingRecords, username: options.remoteProfile,
      signal,
      specialistJob: { specialist: options.specialist, gpuType: loadRunpodConfig(options.remoteProfile).gpuType!, ...storage,
        maxHourlyCost: options.remoteMaxHourly!, maxTotalCost: options.remoteMaxTotal! },
    })
    if (!remote.training_success || !remote.terminated) throw new Error(remote.error ?? remote.termination_error ?? 'Remote specialist training failed')
    return
  }
  const childArguments = [
    TRAINER_PATH,
    '--data', trainingPath,
    '--config', configPath,
    '--output', adapterPath,
    '--skip-gguf',
  ]
  if (validationPath) {
    childArguments.push('--eval-data', validationPath)
  }
  await runChildProcess({
    command: PYTHON_PATH,
    args: childArguments,
    cwd: REPOSITORY_ROOT,
    env: process.env,
    label: `${label}: trainer`,
    signal,
  })
}

function selectedEpochCount(
  policy: DevelopmentSelectionReport['checkpointPolicy'],
  configuredEpochs?: number,
): number {
  if (policy === 'best-loss') return 1
  if (policy === 'epoch-1') return 1
  if (policy === 'epoch-2') return 2
  if (policy === 'final-epoch') {
    if (typeof configuredEpochs === 'number' && Number.isSafeInteger(configuredEpochs) && configuredEpochs >= 1) {
      return configuredEpochs
    }
    throw new Error('Selection policy final-epoch requires positive integer num_train_epochs in training-config.json')
  }
  throw new Error('Selection report has no supported checkpoint policy')
}

async function trainFinalAdapter(
  options: TrainingOptions,
  config: TrainingConfig,
  signal?: AbortSignal,
): Promise<void> {
  const sourceRoot = await assertContainedPath(options.finalFromPath!, OUTPUT_ROOT, '--final-from')
  const reportPath = await assertContainedPath(options.selectionReportPath!, sourceRoot, '--selection-report')
  const report = await readJson<DevelopmentSelectionReport>(reportPath)
  if (
    report.owner !== 'environment-action-selector'
    || report.specialist !== options.specialist
    || report.split !== 'development-cross-validation'
    || report.priorHeldOutUsed !== false
    || typeof report.aggregate?.exactRouting?.rate !== 'number'
    || !Number.isInteger(report.aggregate?.total)
  ) throw new Error('Final training requires a complete action-selector development report')
  const expectedReportPath = resolve(sourceRoot, report.checkpointPolicy === 'best-loss'
    ? 'development-validation.json'
    : `development-validation-${report.checkpointPolicy}.json`)
  if (reportPath !== expectedReportPath) throw new Error('Selection report path does not match its checkpoint policy')

  const { lock, receipt } = await loadPriorEvaluationEvidence()
  const foldArtifacts = await Promise.all([...Array(DEVELOPMENT_FOLD_COUNT).keys()].map(async fold => {
    const foldDir = await assertContainedPath(resolve(sourceRoot, `fold-${fold}`), sourceRoot, `fold ${fold}`)
    const [provenance, foldConfig, validationText] = await Promise.all([
      readJson<FoldProvenance>(await assertContainedPath(resolve(foldDir, 'run-provenance.json'), foldDir, `fold ${fold} provenance`)),
      readJson<TrainingConfig>(await assertContainedPath(resolve(foldDir, 'training-config.json'), foldDir, `fold ${fold} training config`)),
      readFile(await assertContainedPath(resolve(foldDir, 'validation.jsonl'), foldDir, `fold ${fold} validation`), 'utf8'),
    ])
    const records = validationText.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) as Array<ActionSelectorTrainingRecord | TriageTrainingRecord>
    if (
      provenance.owner !== 'environment-action-selector'
      || provenance.baseModel !== config.base_model
      || provenance.fold !== fold
      || provenance.validationRecordCount !== records.length
      || provenance.priorHeldOutDigest !== lock.digest
      || provenance.priorHeldOutUsed !== false
      || records.some(record => record.metadata.developmentFold !== fold)
    ) throw new Error(`fold ${fold}: archived development provenance is invalid`)
    return { provenance, foldConfig, records }
  }))
  const datasetDigests = new Set(foldArtifacts.map(value => value.provenance.developmentDatasetDigest))
  if (datasetDigests.size !== 1) throw new Error('Archived folds do not share one development dataset')
  const foldEpochValues = new Set(foldArtifacts.map(value => value.foldConfig.num_train_epochs))
  if (foldEpochValues.size !== 1) throw new Error('Archived folds do not share one num_train_epochs configuration')
  const configuredFoldEpochs = [...foldEpochValues][0]

  const archivedRecords = foldArtifacts.flatMap(value => value.records)
  const archivedById = new Map(archivedRecords.map(record => [record.metadata.recordId, record]))
  if (archivedById.size !== archivedRecords.length || report.aggregate.total !== archivedRecords.length) {
    throw new Error('Archived development records are incomplete or duplicated')
  }
  const sourceIds = new Set(archivedRecords.map(record => record.metadata.sourceCaseId))
  const sourceSpecialist: Specialist = options.specialist === 'triage' ? 'intent' : options.specialist
  const selectedCases = DEVELOPMENT_CASES.filter(sourceCase => sourceCase.specialist === sourceSpecialist && sourceIds.has(sourceCase.id))
  if (selectedCases.length !== sourceIds.size) throw new Error('Archived development run references unknown source cases')
  let records: Array<ActionSelectorTrainingRecord | TriageTrainingRecord>
  if (options.specialist === 'triage') {
    const triageRecords = await buildTriageRecords(selectedCases, { promptDistill: options.promptDistill })
    const errors = validateTriageRecords(triageRecords, selectedCases, lock.caseIds)
    if (errors.length > 0) throw new Error(`Final triage development records are invalid:\n- ${errors.join('\n- ')}`)
    records = triageRecords
  } else {
    const devRecords = await buildDevelopmentRecords(selectedCases, { promptDistill: options.promptDistill })
    const errors = validateDevelopmentRecords(devRecords, selectedCases, lock.caseIds)
    if (errors.length > 0) throw new Error(`Final development records are invalid:\n- ${errors.join('\n- ')}`)
    records = devRecords
  }
  const archivedInCanonicalOrder = records.map(record => archivedById.get(record.metadata.recordId))
  if (archivedInCanonicalOrder.some(record => !record)
    || sha256(archivedInCanonicalOrder) !== sha256(records)
    || sha256(records) !== [...datasetDigests][0]) {
    throw new Error('Archived development data drifted from its reviewed source cases or Core prompt')
  }

  const epochs = selectedEpochCount(report.checkpointPolicy, typeof configuredFoldEpochs === 'number' ? configuredFoldEpochs : config.num_train_epochs)
  const finalRoot = await assertContainedPath(resolve(options.outputPath, 'final'), options.outputPath, 'Final output directory')
  const trainingPath = resolve(finalRoot, 'training.jsonl')
  const configPath = resolve(finalRoot, 'training-config.json')
  const adapterPath = resolve(finalRoot, 'adapter')
  const finalConfig = {
    ...config,
    num_train_epochs: epochs,
    save_total_limit: epochs,
  }
  console.log(`Final adapter: ${records.length} records / ${selectedCases.length} source cases / ${epochs} epochs`)
  console.log(`Selection evidence: ${reportPath}`)
  console.log(`Retired held-out content not loaded; one-shot digest ${lock.digest}`)
  if (options.dryRun) return
  await mkdir(finalRoot, { recursive: true })
  await Promise.all([
    writeFile(trainingPath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`),
    writeFile(configPath, `${JSON.stringify(finalConfig, null, 2)}\n`),
    writeFile(resolve(finalRoot, 'run-provenance.json'), `${JSON.stringify({
      version: 1,
      owner: 'environment-action-selector',
      mode: 'final-development-training',
      specialist: options.specialist,
      baseModel: config.base_model,
      trainingRecords: records.length,
      trainingSourceCases: selectedCases.length,
      validationRecords: 0,
      epochs,
      archivedDatasetDigest: [...datasetDigests][0],
      priorHeldOutDigest: lock.digest,
      priorHeldOutUsed: false,
      priorOneShotCompletedAt: receipt.completedAt,
      selectionEvidence: {
        path: reportPath.slice(REPOSITORY_ROOT.length + 1),
        digest: sha256(report),
        checkpointPolicy: report.checkpointPolicy,
        configuredFoldEpochs,
        exactRouting: report.aggregate.exactRouting,
        unsafeActionAuthorityErrors: report.aggregate.unsafeActionAuthorityErrors,
        missedPhysicalActions: report.aggregate.missedPhysicalActions,
        wrongPhysicalActions: report.aggregate.wrongPhysicalActions,
        unnecessaryCaptures: report.aggregate.unnecessaryCaptures,
      },
    }, null, 2)}\n`),
  ])
  await runTrainer('final adapter', trainingPath, undefined, configPath, adapterPath, undefined, signal)
  console.log(`Final action-selector adapter complete under ${finalRoot}`)
}

/** Reuse development-selected settings while fitting the current complete development corpus. */
async function trainWithSelectedSettings(
  options: TrainingOptions,
  config: TrainingConfig,
  records: Array<ActionSelectorTrainingRecord | TriageTrainingRecord>,
  priorHeldOutDigest: string,
  signal?: AbortSignal,
): Promise<void> {
  const sourceRoot = await assertContainedPath(options.reuseSettingsFromPath!, OUTPUT_ROOT, '--reuse-settings-from')
  const [previousConfig, provenance] = await Promise.all([
    readJson<TrainingConfig>(await assertContainedPath(resolve(sourceRoot, 'training-config.json'), sourceRoot, 'Source training config')),
    readJson<{
      owner: string; mode: string; specialist: TrainingSpecialist; baseModel: string;
      epochs: number; epochsOverride?: number; archivedDatasetDigest?: string; developmentDatasetDigest?: string; priorHeldOutUsed: boolean;
      selectionEvidence?: { path: string; digest: string; checkpointPolicy?: DevelopmentSelectionReport['checkpointPolicy']; configuredFoldEpochs?: number; [key: string]: unknown };
      settingsSource?: { path: string; baseModel: string; configDigest: string; provenanceDigest: string; datasetDigest: string;
        selectionEvidence: { path: string; digest: string; checkpointPolicy?: DevelopmentSelectionReport['checkpointPolicy']; configuredFoldEpochs?: number; [key: string]: unknown } };
    }>(await assertContainedPath(resolve(sourceRoot, 'run-provenance.json'), sourceRoot, 'Source run provenance')),
  ])
  const isFinal = provenance.mode === 'final-development-training'
  const isReused = provenance.mode === 'reused-development-settings-training'
  const selectionEvidence = isFinal ? provenance.selectionEvidence : provenance.settingsSource?.selectionEvidence
  const compatibleSpecialist = provenance.specialist === options.specialist
    || (options.specialist === 'triage' && provenance.specialist === 'intent')
  if (provenance.owner !== config.owner || (!isFinal && !isReused) || !selectionEvidence?.digest
    || !compatibleSpecialist || !['unsloth/Qwen3.5-0.8B', 'unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B'].includes(provenance.baseModel)
    || provenance.priorHeldOutUsed !== false || previousConfig.base_model !== provenance.baseModel
    || previousConfig.specialist !== provenance.specialist || previousConfig.require_exact_messages !== true
    || previousConfig.train_on_responses_only !== true || previousConfig.num_train_epochs !== provenance.epochs) {
    throw new Error('Selected settings require a matching development-selected final training run')
  }
  const expectedFinalEpochBase = selectionEvidence.configuredFoldEpochs
    ?? (selectionEvidence.checkpointPolicy === 'final-epoch' ? previousConfig.num_train_epochs : undefined)
    ?? config.num_train_epochs
  if (isFinal) {
    const safeReportPath = await assertContainedPath(resolve(REPOSITORY_ROOT, selectionEvidence.path), OUTPUT_ROOT, 'Selection evidence report')
    const report = await readJson<DevelopmentSelectionReport>(safeReportPath)
    if (sha256(report) !== selectionEvidence.digest || report.owner !== config.owner
      || report.specialist !== provenance.specialist || report.split !== 'development-cross-validation'
      || report.priorHeldOutUsed !== false || selectedEpochCount(report.checkpointPolicy, expectedFinalEpochBase) !== provenance.epochs) {
      throw new Error('Archived settings selection evidence does not match its development report')
    }
  } else if (provenance.epochsOverride !== undefined) {
    if (!Number.isSafeInteger(provenance.epochsOverride) || provenance.epochsOverride < 1 || provenance.epochs !== provenance.epochsOverride) {
      throw new Error('Archived reused-settings provenance has an invalid epochsOverride')
    }
  } else if (selectedEpochCount(selectionEvidence.checkpointPolicy, expectedFinalEpochBase) !== provenance.epochs) {
    throw new Error('Archived settings selection evidence does not match its development report')
  }
  const sourceDatasetDigest = provenance.archivedDatasetDigest ?? provenance.developmentDatasetDigest
  // Sequence capacity belongs to the current complete messages, never to an earlier run.
  const epochs = options.epochsOverride ?? provenance.epochs
  const trackedEpochsOverride = options.epochsOverride ?? provenance.epochsOverride
  const recipe: TrainingConfig = {
    ...previousConfig,
    base_model: config.base_model,
    specialist: options.specialist,
    generation_max_new_tokens: config.generation_max_new_tokens,
    num_train_epochs: epochs,
    save_total_limit: Math.min(epochs, 2),
    ...(options.loraRankOverride !== undefined ? { lora_rank: options.loraRankOverride } : {}),
    ...(options.loraAlphaOverride !== undefined ? { lora_alpha: options.loraAlphaOverride } : {}),
    ...(options.learningRateOverride !== undefined ? { learning_rate: options.learningRateOverride } : {}),
    ...(options.batchSizeOverride !== undefined ? { per_device_train_batch_size: options.batchSizeOverride } : {}),
    ...(options.gradAccumOverride !== undefined ? { gradient_accumulation_steps: options.gradAccumOverride } : {}),
  }
  delete recipe.max_seq_length
  if (previousConfig.base_model !== config.base_model) delete recipe.base_model_revision
  const finalRoot = await assertContainedPath(resolve(options.outputPath, 'final'), options.outputPath, 'Final output directory')
  console.log(`Reused settings: ${sourceRoot}; ${epochs} epochs on ${records.length} current development records`)
  console.log(`Recipe source base: ${provenance.baseModel}; fit target base: ${config.base_model}. Source selection evidence does not qualify a different target base.`)
  console.log(`Settings-selection dataset: ${sourceDatasetDigest}; current dataset: ${sha256(records)}`)
  if (options.dryRun) return
  await mkdir(finalRoot, { recursive: true })
  const trainingPath = resolve(finalRoot, 'training.jsonl')
  const configPath = resolve(finalRoot, 'training-config.json')
  await Promise.all([
    writeFile(trainingPath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`),
    writeFile(configPath, `${JSON.stringify(recipe, null, 2)}\n`),
    writeFile(resolve(finalRoot, 'run-provenance.json'), `${JSON.stringify({
      version: 1, owner: config.owner, mode: 'reused-development-settings-training',
      specialist: options.specialist, baseModel: config.base_model, epochs,
      ...(trackedEpochsOverride !== undefined ? { epochsOverride: trackedEpochsOverride } : {}),
      trainingRecords: records.length, validationRecords: 0,
      developmentDatasetDigest: sha256(records), priorHeldOutDigest, priorHeldOutUsed: false,
      settingsSource: provenance.settingsSource ?? { path: sourceRoot, baseModel: provenance.baseModel, configDigest: sha256(previousConfig), provenanceDigest: sha256(provenance),
        datasetDigest: provenance.archivedDatasetDigest, selectionEvidence: provenance.selectionEvidence },
    }, null, 2)}\n`),
  ])
  await runTrainer('final adapter with reused settings', trainingPath, undefined, configPath, resolve(finalRoot, 'adapter'), options, signal)
}

export async function main(arguments_: string[] = process.argv.slice(2), externalSignal?: AbortSignal): Promise<void> {
  const options = parseOptions(arguments_)
  options.outputPath = await assertContainedPath(options.outputPath, OUTPUT_ROOT, 'Training output')
  await Promise.all([access(PYTHON_PATH), access(TRAINER_PATH), access(CONFIG_PATH)])
  const config = { ...await readJson<TrainingConfig>(CONFIG_PATH), ...(options.baseModel ? { base_model: options.baseModel } : {}), specialist: options.specialist,
    generation_max_new_tokens: options.specialist === 'task' ? 768 : options.specialist === 'triage' ? 128 : 384,
  } as TrainingConfig
  if (
    config.owner !== 'environment-action-selector'
    || !['unsloth/Qwen3.5-0.8B', 'unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B'].includes(config.base_model ?? '')
    || config.require_exact_messages !== true
    || config.train_on_responses_only !== true
    || config.development_fold_count !== DEVELOPMENT_FOLD_COUNT
  ) throw new Error('Training config does not match the system-owned supported Qwen3.5 action-selector contract')

  await withProcessAbortSignal(externalSignal, async signal => {
    if (options.finalFromPath) {
      await trainFinalAdapter(options, config, signal)
      return
    }
    if (options.reviewedDataPath) {
      await trainReviewedAdapter(options, config, signal)
      return
    }

    const { lock: priorLock, receipt: priorReceipt } = await loadPriorEvaluationEvidence()
    let allRecords: Array<ActionSelectorTrainingRecord | TriageTrainingRecord>
    if (options.specialist === 'triage') {
      const triageRecords = await buildTriageRecords(DEVELOPMENT_CASES, { promptDistill: options.promptDistill })
      const errors = validateTriageRecords(triageRecords, DEVELOPMENT_CASES, priorLock.caseIds)
      if (errors.length > 0) throw new Error(`Triage development records are invalid:\n- ${errors.join('\n- ')}`)
      allRecords = triageRecords
      if (!options.dryRun) {
        await mkdir(options.outputPath, { recursive: true })
        const [evalRecords, regRecords] = await Promise.all([
          buildTriageRecords(EVALUATION_CASES, { promptDistill: options.promptDistill }),
          buildTriageRecords(REGRESSION_CASES, { promptDistill: options.promptDistill }),
        ])
        await Promise.all([
          writeFile(resolve(options.outputPath, 'distilled-evaluation.jsonl'), `${evalRecords.map(r => JSON.stringify(r)).join('\n')}\n`),
          writeFile(resolve(options.outputPath, 'distilled-regression.jsonl'), `${regRecords.map(r => JSON.stringify(r)).join('\n')}\n`),
        ])
      }
    } else if (options.promptDistill) {
      const devRecords = await buildDevelopmentRecords(DEVELOPMENT_CASES, { promptDistill: true })
      const errors = validateDevelopmentRecords(devRecords, undefined, priorLock.caseIds)
      if (errors.length > 0) throw new Error(`Prompt-distilled development records are invalid:\n- ${errors.join('\n- ')}`)
      allRecords = devRecords
      if (!options.dryRun) {
        await mkdir(options.outputPath, { recursive: true })
        const [evalRecords, regRecords] = await Promise.all([
          buildDevelopmentRecords(EVALUATION_CASES.filter(item => item.specialist === options.specialist), { promptDistill: true }),
          buildDevelopmentRecords(REGRESSION_CASES.filter(item => item.specialist === options.specialist), { promptDistill: true }),
        ])
        await Promise.all([
          writeFile(resolve(options.outputPath, 'distilled-evaluation.jsonl'), `${evalRecords.map(r => JSON.stringify(r)).join('\n')}\n`),
          writeFile(resolve(options.outputPath, 'distilled-regression.jsonl'), `${regRecords.map(r => JSON.stringify(r)).join('\n')}\n`),
        ])
      }
    } else {
      const expectedRecords = await buildDevelopmentRecords()
      const devRecords = (await readFile(DEVELOPMENT_RECORDS_PATH, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)) as ActionSelectorTrainingRecord[]
      const errors = validateDevelopmentRecords(devRecords, undefined, priorLock.caseIds)
      if (errors.length > 0) throw new Error(`Development records are invalid:\n- ${errors.join('\n- ')}`)
      if (sha256(devRecords) !== sha256(expectedRecords)) {
        throw new Error('Development records drifted from the reviewed source cases or Core prompt builder')
      }
      const manifest = await readJson<Record<string, unknown>>(DEVELOPMENT_MANIFEST_PATH)
      const expectedManifest = await buildDevelopmentManifest(devRecords)
      if (sha256(manifest) !== sha256(expectedManifest)) {
        throw new Error('Development manifest drifted; regenerate before training')
      }
      if (
        manifest.priorLockedDigest !== priorLock.digest
        || manifest.priorLockedCasesUsed !== false
        || manifest.priorOneShotCompletedAt !== priorReceipt.completedAt
      ) {
        throw new Error('Retired one-shot evaluation provenance is invalid')
      }
      allRecords = devRecords
    }

    const checkedInRecords = allRecords.filter(record => record.metadata.specialist === options.specialist)
    console.log(`Validated ${checkedInRecords.length} development-only action-selector records`)
    console.log(`Retired held-out content not loaded; one-shot digest ${priorLock.digest}`)
    if (options.reuseSettingsFromPath) {
      await trainWithSelectedSettings(options, config, checkedInRecords, priorLock.digest, signal)
      return
    }
    console.log(`Folds: ${options.folds.join(', ')}${options.folds.length > 1 ? ' (sequential GPU jobs)' : ''}`)

    const jobs = options.folds.map(fold => async () => {
      signal.throwIfAborted()
      const foldRoot = await assertContainedPath(resolve(options.outputPath, `fold-${fold}`), options.outputPath, `fold ${fold}`)
      const training = checkedInRecords.filter(record => record.metadata.developmentFold !== fold)
      const validation = checkedInRecords.filter(record => record.metadata.developmentFold === fold)
      const trainingSourceIds = new Set(training.map(record => record.metadata.sourceCaseId))
      const validationSourceIds = new Set(validation.map(record => record.metadata.sourceCaseId))
      if ([...validationSourceIds].some(id => trainingSourceIds.has(id))) {
        throw new Error(`fold ${fold}: source-case leakage detected`)
      }
      const trainingPath = resolve(foldRoot, 'training.jsonl')
      const validationPath = resolve(foldRoot, 'validation.jsonl')
      const adapterPath = resolve(foldRoot, 'adapter')
      const provenance = {
        version: 1,
        owner: 'environment-action-selector',
        specialist: options.specialist,
        baseModel: config.base_model,
        fold,
        trainingRecordCount: training.length,
        validationRecordCount: validation.length,
        trainingSourceCaseCount: trainingSourceIds.size,
        validationSourceCaseCount: validationSourceIds.size,
        developmentDatasetDigest: sha256(checkedInRecords),
        priorHeldOutDigest: priorLock.digest,
        priorHeldOutUsed: false,
      }
      console.log(`fold ${fold}: ${training.length} train / ${validation.length} validation records; ${trainingSourceIds.size}/${validationSourceIds.size} source cases`)
      if (options.dryRun) return
      await mkdir(foldRoot, { recursive: true })
      await Promise.all([
        writeFile(trainingPath, `${training.map(record => JSON.stringify(record)).join('\n')}\n`),
        writeFile(validationPath, `${validation.map(record => JSON.stringify(record)).join('\n')}\n`),
        writeFile(resolve(foldRoot, 'training-config.json'), `${JSON.stringify(config, null, 2)}\n`),
        writeFile(resolve(foldRoot, 'run-provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`),
      ])
      await runTrainer(`fold ${fold}`, trainingPath, validationPath, resolve(foldRoot, 'training-config.json'), adapterPath, undefined, signal)
    })
    for (const job of jobs) await job()
    if (!options.dryRun) console.log(`All requested folds completed under ${options.outputPath}`)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
