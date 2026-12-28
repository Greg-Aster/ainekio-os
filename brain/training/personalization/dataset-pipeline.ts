import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  audit, systemPaths, inspectTrainingDataset, readTrainingDataSettings,
  selectPersonalizationDataset, trainingPersonaContext,
  readTrainingDatasetHistory, trainingSampleContentHash,
  selectReviewedPersonalizationDataset,
  isPersonaPromptInjectionEnabled,
  getProfileStorageConfig, getProfilePaths, storageClient,
  isProfileUnlocked, getCachedKey, encrypt, decrypt, ENCRYPTED_EXTENSION,
  type ReviewedPersonalizationDataset, type TrainingDatasetInspection,
} from '@metahuman/core'
import type { CognitiveMode, TrainingDataSettings } from '@metahuman/core/training-schema'

export type PersonalizationProgram = 'organizer' | 'curator'
interface ProgramRunOptions { actor: string; captureOutput?: boolean; logPrefix: string; signal?: AbortSignal }
type ProgramRunner = (program: PersonalizationProgram, args: string[], options: ProgramRunOptions) => Promise<number>

interface DatasetPipelineDependencies {
  runProgram?: ProgramRunner
  inspection?: Pick<TrainingDatasetInspection, 'records' | 'sources' | 'cutoff' | 'errors'>
  settings?: TrainingDataSettings
  personaContext?: string
}

export interface PreparePersonalizationDatasetOptions {
  actor: string
  baseModel: string
  captureProgramOutput?: boolean
  datasetPaths: string[]
  logPrefix: string
  maxSamples?: number | null
  modeFilter?: CognitiveMode
  olderSamples?: number
  outputRoot: string
  recentDays?: number
  skipPreprocessing?: boolean
  username: string
  cutoff?: string
  signal?: AbortSignal
  reviewedDataset?: ReviewedPersonalizationDataset
}

export interface PreparedPersonalizationDataset {
  datasetBytes: number
  datasetPaths: string[]
  sampleCount: number
  evaluationPaths: string[]
  evaluationCount: number
  manifestPath: string
  datasetId: string
  systemPrompt?: string
  encryptedAtRest?: boolean
}

const tsxPath = path.join(systemPaths.root, 'node_modules', '.bin', 'tsx')
const programPaths: Record<PersonalizationProgram, string> = {
  organizer: path.join(systemPaths.brain, 'agents', 'organizer', 'cli.ts'),
  curator: path.join(systemPaths.brain, 'agents', 'curator', 'cli.ts'),
}

const SECRET_SUBPROCESS_ENV_PATTERN = /^(?:RUNPOD_|S3_|AWS_SECRET_ACCESS_KEY$|AWS_ACCESS_KEY_ID$|AWS_SESSION_TOKEN$)/i

/** Strip RunPod and S3/AWS credentials before spawning local child processes. */
export function sanitizeSubprocessEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || SECRET_SUBPROCESS_ENV_PATTERN.test(key)) continue
    cleaned[key] = value
  }
  return cleaned
}

function isAes256Profile(username: string): boolean {
  try {
    return getProfileStorageConfig(username)?.encryption?.type === 'aes256'
  } catch {
    return false
  }
}

function requireProfileAesKey(username: string): Buffer {
  const rootResult = storageClient.resolveProfileRoot(username)
  if (!rootResult.success || !rootResult.profileRoot) {
    throw new Error(rootResult.error || `Cannot resolve encrypted profile root for ${username}`)
  }
  if (!isProfileUnlocked(rootResult.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.')
  }
  const key = getCachedKey(rootResult.profileRoot)
  if (!key) {
    throw new Error('Profile is locked. Please unlock first.')
  }
  return key
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  fs.chmodSync(dirPath, 0o700)
}

function isWithinDir(target: string, root: string): boolean {
  const resolvedTarget = path.resolve(target)
  const resolvedRoot = path.resolve(root)
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep)
}

function writeArtifactAtRest(
  username: string,
  targetPath: string,
  content: string,
  aesKey: Buffer | null,
): string {
  const dir = path.dirname(targetPath)
  ensurePrivateDir(dir)
  if (!aesKey) {
    fs.writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.chmodSync(targetPath, 0o600)
    return targetPath
  }
  const encryptedPath = targetPath.endsWith(ENCRYPTED_EXTENSION)
    ? targetPath
    : `${targetPath}${ENCRYPTED_EXTENSION}`
  if (fs.existsSync(targetPath) || fs.existsSync(encryptedPath)) {
    throw new Error('Dataset output already exists: ' + targetPath)
  }
  let profileOut: string | null = null
  try {
    profileOut = getProfilePaths(username).out
  } catch {
    profileOut = null
  }
  if (profileOut && isWithinDir(targetPath, profileOut)) {
    const relativePath = path.relative(profileOut, targetPath)
    const writeResult = storageClient.writeSync({
      username,
      category: 'output',
      relativePath,
      data: content,
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!writeResult.success || !writeResult.path) {
      throw new Error(writeResult.error || `Failed to persist encrypted dataset artifact: ${targetPath}`)
    }
    ensurePrivateDir(path.dirname(writeResult.path))
    fs.chmodSync(writeResult.path, 0o600)
    return writeResult.path
  }
  const encrypted = encrypt(Buffer.from(content, 'utf8'), aesKey)
  fs.writeFileSync(encryptedPath, JSON.stringify(encrypted), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  fs.chmodSync(encryptedPath, 0o600)
  return encryptedPath
}

/** Read a personalization artifact transparently whether stored plaintext or AES-256 encrypted. */
export function readPersonalizationArtifact(username: string, artifactPath: string): string {
  if (!artifactPath.endsWith(ENCRYPTED_EXTENSION)) {
    return fs.readFileSync(artifactPath, 'utf8')
  }
  const key = requireProfileAesKey(username)
  const payload = JSON.parse(fs.readFileSync(artifactPath, 'utf8'))
  return decrypt(payload, key).toString('utf8')
}

/**
 * Materialize plaintext inputs strictly inside an ephemeral 0o700 directory with
 * 0o600 files when an AES-256 profile's dataset is encrypted at rest, and remove
 * the directory unconditionally in finally.
 */
export async function withMaterializedPersonalizationDataset<T>(
  username: string,
  dataset: Pick<PreparedPersonalizationDataset, 'datasetPaths' | 'evaluationPaths' | 'manifestPath' | 'encryptedAtRest'>,
  work: (paths: { trainingPath: string; evaluationPath: string; manifestPath: string }) => Promise<T>,
): Promise<T> {
  const trainSource = dataset.datasetPaths[0]
  const evalSource = dataset.evaluationPaths[0]
  if (!trainSource || !evalSource) {
    throw new Error('Prepared personalization dataset is missing training or evaluation paths')
  }
  const encrypted = dataset.encryptedAtRest === true
    || trainSource.endsWith(ENCRYPTED_EXTENSION)
    || evalSource.endsWith(ENCRYPTED_EXTENSION)
    || dataset.manifestPath.endsWith(ENCRYPTED_EXTENSION)
  if (!encrypted) {
    return work({
      trainingPath: trainSource,
      evaluationPath: evalSource,
      manifestPath: dataset.manifestPath,
    })
  }
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-training-stage-'))
  try {
    fs.chmodSync(stagingDir, 0o700)
    const trainingPath = path.join(stagingDir, 'train.jsonl')
    const evaluationPath = path.join(stagingDir, 'train.eval.jsonl')
    const manifestPath = path.join(stagingDir, 'dataset-manifest.json')
    for (const [src, dst] of [
      [trainSource, trainingPath],
      [evalSource, evaluationPath],
      [dataset.manifestPath, manifestPath],
    ] as const) {
      const plaintext = readPersonalizationArtifact(username, src)
      fs.writeFileSync(dst, plaintext, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      fs.chmodSync(dst, 0o600)
    }
    return await work({ trainingPath, evaluationPath, manifestPath })
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

export function parsePositiveInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return parsed
}

export function parseCognitiveMode(value: string, name: string): CognitiveMode {
  if (value !== 'dual' && value !== 'emulation' && value !== 'agent' && value !== 'environment') {
    throw new Error(`${name} must be dual, emulation, agent, or environment`)
  }
  return value
}

async function runPersonalizationProgram(
  program: PersonalizationProgram,
  args: string[],
  options: ProgramRunOptions,
): Promise<number> {
  options.signal?.throwIfAborted()
  const programPath = programPaths[program]
  if (!fs.existsSync(programPath)) {
    console.error(`[${options.logPrefix}] Program not found: ${programPath}`)
    return 1
  }
  if (!fs.existsSync(tsxPath)) {
    console.error(`[${options.logPrefix}] tsx executable not found: ${tsxPath}`)
    return 1
  }

  console.log(`[${options.logPrefix}] Running: ${program} ${args.join(' ')}`)

  return new Promise((resolve, reject) => {
    const captureOutput = options.captureOutput === true
    const child = spawn(tsxPath, [programPath, ...args], {
      cwd: systemPaths.root,
      env: sanitizeSubprocessEnv(process.env),
      stdio: captureOutput ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    })

    let stdout = ''
    let stderr = ''
    let abortReason: unknown

    const terminateChild = (reason: unknown) => {
      if (abortReason === undefined) abortReason = reason
      try {
        child.kill('SIGTERM')
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') throw error
      }
    }
    const onAbort = () => terminateChild(options.signal?.reason ?? new Error(`${program} aborted`))
    const onProcessSignal = (sig: NodeJS.Signals) => terminateChild(new Error(`${program} interrupted by ${sig}`))

    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    } else {
      process.on('SIGTERM', onProcessSignal)
      process.on('SIGINT', onProcessSignal)
    }

    const cleanup = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort)
      } else {
        process.removeListener('SIGTERM', onProcessSignal)
        process.removeListener('SIGINT', onProcessSignal)
      }
    }

    if (captureOutput && child.stdout && child.stderr) {
      child.stdout.on('data', data => {
        const text = data.toString()
        stdout += text
        process.stdout.write(`[${program}] ${text}`)
      })
      child.stderr.on('data', data => {
        const text = data.toString()
        stderr += text
        process.stderr.write(`[${program}] ${text}`)
      })
    }

    child.once('error', error => {
      cleanup()
      reject(error)
    })
    child.once('close', (code, signal) => {
      cleanup()
      if (abortReason !== undefined) {
        reject(abortReason instanceof Error ? abortReason : new Error(String(abortReason)))
        return
      }
      const exitCode = signal ? 1 : (code ?? 1)
      if (exitCode !== 0) {
        audit({
          level: 'error',
          category: 'action',
          event: `${program}_failed`,
          details: { args, exitCode, signal, stdout, stderr },
          actor: options.actor,
        })
      }
      resolve(exitCode)
    })
  })
}

async function requireSuccessfulProgram(
  program: PersonalizationProgram,
  args: string[],
  options: PreparePersonalizationDatasetOptions,
  runner: ProgramRunner,
): Promise<void> {
  const exitCode = await runner(program, args, {
    actor: options.actor,
    captureOutput: options.captureProgramOutput,
    logPrefix: options.logPrefix,
    signal: options.signal,
  })
  if (exitCode !== 0) {
    throw new Error(`${program} failed with exit code ${exitCode}`)
  }
}

export async function preparePersonalizationDataset(
  options: PreparePersonalizationDatasetOptions,
  dependencies: DatasetPipelineDependencies = {},
): Promise<PreparedPersonalizationDataset> {
  if (!options.username.trim()) throw new Error('username is required')
  options.signal?.throwIfAborted()
  if (!options.baseModel.trim()) throw new Error('baseModel is required')
  if (options.datasetPaths.length === 0) throw new Error('At least one dataset path is required')
  const cutoff = options.cutoff ?? process.env.METAHUMAN_DATASET_CUTOFF ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(cutoff))) throw new Error('Dataset cutoff must be a valid timestamp')
  const manifestPath = path.join(options.outputRoot, 'dataset-manifest.json')
  if (fs.existsSync(manifestPath) || fs.existsSync(`${manifestPath}${ENCRYPTED_EXTENSION}`)) {
    throw new Error('This run already has a frozen dataset; use a new run directory')
  }
  const encryptedProfile = isAes256Profile(options.username)
  const aesKey = encryptedProfile ? requireProfileAesKey(options.username) : null
  const runProgram = dependencies.runProgram ?? runPersonalizationProgram
  const settings = dependencies.settings ?? readTrainingDataSettings(options.username)
  if (!options.skipPreprocessing && !options.reviewedDataset) {
    await requireSuccessfulProgram('organizer', ['--username', options.username, '--all', '--limit', '500'], options, runProgram)
    await requireSuccessfulProgram('curator', ['--username', options.username, '--all', '--cutoff', cutoff], options, runProgram)
  }
  const inspection = dependencies.inspection ?? (options.reviewedDataset
    ? { records: [], sources: [], cutoff, errors: [] }
    : inspectTrainingDataset(options.username, Date.parse(cutoff)))
  options.signal?.throwIfAborted()
  if (Date.parse(inspection.cutoff) !== Date.parse(cutoff)) throw new Error('Dataset inspection does not match its source cutoff')
  const systemPrompt = dependencies.personaContext ?? trainingPersonaContext(options.username, settings)
  const personaContexts = {
    'human-continuation': dependencies.personaContext ?? trainingPersonaContext(options.username, settings, 'human-continuation'),
    'assistant-continuation': dependencies.personaContext ?? trainingPersonaContext(options.username, settings, 'assistant-continuation'),
  }
  const selected = options.reviewedDataset
    ? selectReviewedPersonalizationDataset(options.reviewedDataset, settings, cutoff,
      dependencies.inspection ? undefined : readTrainingDatasetHistory(options.username))
    : selectPersonalizationDataset(inspection, settings, { ...options, personaContexts,
      graduatedPersonaStage: !isPersonaPromptInjectionEnabled(options.username),
      history: dependencies.inspection ? undefined : readTrainingDatasetHistory(options.username) })
  if (selected.train.length === 0) throw new Error('No eligible training examples for the selected objective and source weights')
  if (selected.evaluation.length === 0) throw new Error('No independent evaluation group is available; collect more reviewed sessions before training')

  // Messages stay unwrapped. The trainer owns exactly one tokenizer template and
  // masks every token except the final assistant continuation.
  const trainingText = selected.train.map(row => JSON.stringify(row)).join('\n') + '\n'
  const evaluationText = selected.evaluation.map(row => JSON.stringify(row)).join('\n') + '\n'
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
  const trainSourceIds = [...new Set(selected.train.flatMap(row => row.metadata.sourceIds))].sort()
  const evaluationSourceIds = [...new Set(selected.evaluation.flatMap(row => row.metadata.sourceIds))].sort()
  if (trainSourceIds.some(id => evaluationSourceIds.includes(id))) throw new Error('Training and evaluation share a source identity')
  const sourceHashes = Object.fromEntries([...selected.train, ...selected.evaluation]
    .flatMap(row => Object.entries(row.metadata.sourceHashes)).sort(([a], [b]) => a.localeCompare(b)))
  const snapshot = {
    version: 2, baseModel: options.baseModel, cutoff: selected.cutoff, settings,
    selection: { maxSamples: options.maxSamples === undefined ? 3000 : options.maxSamples, modeFilter: options.modeFilter ?? null,
      recentDays: options.recentDays ?? 36500, olderSamples: options.olderSamples ?? 0 },
    supervision: 'final-assistant-only',
    systemPrompt: systemPrompt ?? null,
    systemPromptsByObjective: Object.fromEntries(Object.entries(personaContexts).map(([objective, prompt]) => [objective, prompt ?? null])),
    ...(options.reviewedDataset ? {
      review: options.reviewedDataset.review,
      systemPromptsBySample: Object.fromEntries([...selected.train, ...selected.evaluation]
        .map(row => [row.id, row.messages.find(message => message.role === 'system')?.content ?? null])),
    } : {}),
    train: { sha256: sha256(trainingText), count: selected.train.length, sourceIds: trainSourceIds,
      sampleIds: selected.train.map(row => row.id), groups: [...new Set(selected.train.map(row => row.metadata.group))], contentHashes: selected.train.map(trainingSampleContentHash) },
    evaluation: { sha256: sha256(evaluationText), count: selected.evaluation.length, sourceIds: evaluationSourceIds,
      sampleIds: selected.evaluation.map(row => row.id), groups: [...new Set(selected.evaluation.map(row => row.metadata.group))], contentHashes: selected.evaluation.map(trainingSampleContentHash) },
    sourceHashes, excluded: selected.excluded, inspectionErrors: inspection.errors,
  }
  const datasetId = sha256(JSON.stringify(snapshot))
  const writtenDatasetPaths: string[] = []
  const evaluationPaths: string[] = []
  const destinations = options.datasetPaths.flatMap(file => [path.resolve(file), path.resolve(file.replace(/\.jsonl$/, '') + '.eval.jsonl')])
  if (new Set(destinations).size !== destinations.length
    || destinations.some(file => fs.existsSync(file) || fs.existsSync(`${file}${ENCRYPTED_EXTENSION}`))) {
    throw new Error('Dataset destinations must be distinct, unused paths')
  }
  for (const datasetPath of options.datasetPaths) {
    const evaluationPath = datasetPath.replace(/\.jsonl$/, '') + '.eval.jsonl'
    if (fs.existsSync(datasetPath) || fs.existsSync(`${datasetPath}${ENCRYPTED_EXTENSION}`)
      || fs.existsSync(evaluationPath) || fs.existsSync(`${evaluationPath}${ENCRYPTED_EXTENSION}`)) {
      throw new Error('Dataset output already exists: ' + datasetPath)
    }
    writtenDatasetPaths.push(writeArtifactAtRest(options.username, datasetPath, trainingText, aesKey))
    evaluationPaths.push(writeArtifactAtRest(options.username, evaluationPath, evaluationText, aesKey))
  }
  ensurePrivateDir(options.outputRoot)
  // The manifest is committed last; an interrupted preparation is never a
  // complete dataset and cannot be submitted to a trainer.
  const writtenManifestPath = writeArtifactAtRest(
    options.username,
    manifestPath,
    JSON.stringify({ ...snapshot, datasetId }, null, 2) + '\n',
    aesKey,
  )
  audit({ category: 'action', level: 'info', event: 'personalization_dataset_prepared', actor: options.actor,
    details: { datasetId, training: selected.train.length, evaluation: selected.evaluation.length, excluded: selected.excluded, encryptedAtRest: encryptedProfile } })
  return {
    datasetBytes: Buffer.byteLength(trainingText), datasetPaths: writtenDatasetPaths, sampleCount: selected.train.length,
    evaluationPaths, evaluationCount: selected.evaluation.length, manifestPath: writtenManifestPath, datasetId, systemPrompt,
    encryptedAtRest: encryptedProfile,
  }
}
