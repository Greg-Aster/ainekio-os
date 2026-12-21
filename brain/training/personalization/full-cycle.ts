/**
 * Shared personalization worker and CLI bridge.
 * Core's training launcher admits every CLI/UI job; this worker orchestrates its
 * frozen dataset, trainer and candidate verification without activating a model.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import {
  systemPaths, getProfilePaths, readProfileTrainingConfig, trainingLaunchConfigForProfile,
  launchTrainingJob, loadRunpodConfig, verifyTrainingCandidate,
  finalizeTrainingProcess, type TrainingProcessName,
  readSleepRuntimeState,
  type TrainingLaunchConfig, type TrainingMethod,
} from '@metahuman/core'
import { parseTrainingDataSettings, type CognitiveMode } from '@metahuman/core/training-schema'
import { withUserContext } from '@metahuman/core/context'
import { requireUserInfo } from '@metahuman/core/user-resolver'
import {
  preparePersonalizationDataset,
  parsePositiveInteger,
  parseCognitiveMode,
  readPersonalizationArtifact,
  sanitizeSubprocessEnv,
  withMaterializedPersonalizationDataset,
} from './dataset-pipeline.js'
import { runRemoteTraining } from './lora-trainer.js'

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/
const RUN_LABEL_PATTERN = /^\d{4}-\d{2}-\d{2}T[0-9TZ-]+$/

function writePrivateJsonAtomically(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(tempPath, 0o600)
    fs.renameSync(tempPath, filePath)
  } catch (error) {
    try { fs.unlinkSync(tempPath) } catch {}
    throw error
  }
}

/** Validate METAHUMAN_TRAINING_CONFIG_PATH lexical and realpath containment BEFORE reading it. */
export function resolveAdmittedTrainingConfigPath(
  username: string,
  env: NodeJS.ProcessEnv = process.env,
): { runLabel: string; date: string; workDirectory: string; configPath: string } {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(`Invalid training username: ${username}`)
  }
  const runLabel = env.METAHUMAN_TRAINING_RUN_LABEL
  const rawConfigPath = env.METAHUMAN_TRAINING_CONFIG_PATH
  if (!runLabel || !RUN_LABEL_PATTERN.test(runLabel) || !rawConfigPath) {
    throw new Error('This worker requires a job admitted by the Core training launcher')
  }
  const date = runLabel.slice(0, 10)
  const runsRoot = path.join(systemPaths.root, 'metahuman-runs')
  const workDirectory = path.join(runsRoot, username, date, runLabel)
  const expectedConfigPath = path.join(workDirectory, 'config.json')
  if (path.resolve(rawConfigPath) !== expectedConfigPath) {
    throw new Error('Training configuration is outside the admitted run')
  }
  const realRunsRoot = fs.realpathSync(runsRoot)
  const realWorkDir = fs.realpathSync(workDirectory)
  const realConfigPath = fs.realpathSync(expectedConfigPath)
  if (!realWorkDir.startsWith(realRunsRoot + path.sep) || realConfigPath !== path.join(realWorkDir, 'config.json')) {
    throw new Error('Training configuration resolves outside the admitted run')
  }
  if (!fs.statSync(realConfigPath).isFile()) {
    throw new Error('Training configuration is not a regular file')
  }
  return { runLabel, date, workDirectory: realWorkDir, configPath: realConfigPath }
}

/** Preserve saved profile mode_filter unless explicitly overridden on the CLI. */
export function buildCliTrainingConfig(
  profileConfig: TrainingLaunchConfig,
  modeFilter?: CognitiveMode,
): TrainingLaunchConfig {
  return {
    ...profileConfig,
    ...(modeFilter !== undefined ? { mode_filter: modeFilter } : {}),
  }
}

const execFileAsync = promisify(execFile)
const LLAMA_CPP_USER_SERVICE = 'llama-cpp.service'
const MIN_LOCAL_TRAINING_CUDA0_FREE_MIB = 14_848

async function queryCuda0FreeVramMiB(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=memory.free', '--format=csv,noheader,nounits', '-i', '0'],
      { timeout: 5_000 },
    )
    const freeMiB = Number(stdout.trim().split('\n')[0]?.trim())
    return Number.isFinite(freeMiB) ? freeMiB : null
  } catch {
    return null
  }
}

async function getLlamaCppServiceState(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('systemctl', ['--user', 'is-active', LLAMA_CPP_USER_SERVICE], {
      timeout: 10_000,
    })
    return stdout.trim()
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout
    return typeof stdout === 'string' ? stdout.trim() : ''
  }
}

export async function runLocalTraining(options: {
  workDirectory: string; outputDirectory: string; trainingPath: string; evaluationPath: string
  configPath: string; manifestPath: string
  signal?: AbortSignal
}): Promise<void> {
  options.signal?.throwIfAborted()
  const python = path.join(systemPaths.root, 'venv/bin/python3')
  if (!fs.existsSync(python)) throw new Error('Local training environment is missing; run ./bin/setup-local-training')

  let stoppedLlamaCppService = false
  if (process.env.METAHUMAN_SKIP_SERVICE_STOP !== '1') {
    const freeMiB = await queryCuda0FreeVramMiB()
    if (freeMiB === null || freeMiB < MIN_LOCAL_TRAINING_CUDA0_FREE_MIB) {
      const serviceState = await getLlamaCppServiceState()
      if (serviceState === 'active' || serviceState === 'activating') {
        console.log(`[full-cycle] Stopping ${LLAMA_CPP_USER_SERVICE} (${serviceState}) to free VRAM for local training`)
        await execFileAsync('systemctl', ['--user', 'stop', LLAMA_CPP_USER_SERVICE], { timeout: 30_000 })
        stoppedLlamaCppService = true
      }
    }
  }

  try {
    options.signal?.throwIfAborted()
    const childEnv = sanitizeSubprocessEnv(process.env)
    const child = spawn(python, [
      path.join(systemPaths.root, 'docker/runpod-trainer/train_unsloth.py'),
      '--data', options.trainingPath, '--eval-data', options.evaluationPath,
      '--manifest', options.manifestPath, '--config', options.configPath, '--output', options.outputDirectory,
    ], {
      cwd: options.workDirectory,
      stdio: 'inherit',
      env: {
        ...childEnv,
        CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
        CUDA_VISIBLE_DEVICES: childEnv.CUDA_VISIBLE_DEVICES ?? '0',
        PYTHONUNBUFFERED: '1',
        UNSLOTH_SKIP_SYSTEM_INSTALL: '1',
        UNSLOTH_CE_LOSS_N_CHUNKS: childEnv.UNSLOTH_CE_LOSS_N_CHUNKS ?? '16',
        PYTORCH_CUDA_ALLOC_CONF: childEnv.PYTORCH_CUDA_ALLOC_CONF ?? 'expandable_segments:True',
        UNSLOTH_COMPILE_DISABLE: childEnv.UNSLOTH_COMPILE_DISABLE ?? '1',
        TORCH_COMPILE_DISABLE: childEnv.TORCH_COMPILE_DISABLE ?? '1',
      },
    })
    let abortReason: unknown
    const onAbort = () => {
      if (abortReason === undefined) abortReason = options.signal?.reason ?? new Error('Local trainer aborted')
      try { child.kill('SIGTERM') } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') throw error
      }
    }
    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      await new Promise<void>((resolve, reject) => {
        let failure: Error | undefined
        child.once('error', error => { failure = error; reject(error) })
        child.once('close', (code, signal) => {
          if (abortReason !== undefined) {
            reject(abortReason instanceof Error ? abortReason : new Error(String(abortReason)))
            return
          }
          if (code === 0 && !signal) resolve()
          else reject(failure ?? new Error('Local trainer failed: ' + (signal ?? 'exit ' + code)))
        })
      })
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  } finally {
    if (stoppedLlamaCppService) {
      try {
        console.log(`[full-cycle] Restarting ${LLAMA_CPP_USER_SERVICE} after local training`)
        await execFileAsync('systemctl', ['--user', 'start', LLAMA_CPP_USER_SERVICE], { timeout: 30_000 })
      } catch (restartError) {
        console.error(`[full-cycle] Failed to restart ${LLAMA_CPP_USER_SERVICE}:`, (restartError as Error).message)
      }
    }
  }
}

export async function runPersonalizationCycle(username: string, method: TrainingMethod, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const { runLabel, date, workDirectory, configPath } = resolveAdmittedTrainingConfigPath(username)
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  if (cfg.training_mode !== (method === 'fine-tune' ? 'full_finetune' : 'lora')) throw new Error('Worker method differs from its admitted configuration')
  const settings = parseTrainingDataSettings(cfg.data)
  const profile = getProfilePaths(username)
  const outputRoot = path.join(profile.out, 'adapters', date, runLabel)
  const candidateDirectory = path.join(outputRoot, method === 'fine-tune' ? 'model' : 'adapter')
  fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 })
  fs.chmodSync(outputRoot, 0o700)
  const summaryPath = path.join(outputRoot, 'run.json')
  if (fs.existsSync(summaryPath)) throw new Error('This training run already has an execution receipt')
  const summary: Record<string, unknown> = {
    version: 2, runLabel, username, method, trainingTarget: cfg.trainingTarget, baseModel: cfg.base_model, startedAt: new Date().toISOString(),
    status: 'preparing', candidateDirectory, workDirectory, activation: 'not-activated',
  }
  writePrivateJsonAtomically(summaryPath, summary)
  console.log('[full-cycle] Starting ' + method + ' for user: ' + username)
  console.log('[full-cycle] Training base model: ' + cfg.base_model)
  try {
    const frozenConfigCopy = path.join(outputRoot, 'config.json')
    fs.copyFileSync(configPath, frozenConfigCopy, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(frozenConfigCopy, 0o600)
    const dataset = await preparePersonalizationDataset({
      actor: username, baseModel: cfg.base_model, datasetPaths: [path.join(outputRoot, 'train.jsonl')],
      logPrefix: 'full-cycle', maxSamples: cfg.max_samples, outputRoot,
      recentDays: cfg.monthly_training ? cfg.days_recent ?? 30 : undefined,
      olderSamples: cfg.monthly_training ? cfg.old_samples ?? 3000 : undefined,
      modeFilter: cfg.mode_filter as CognitiveMode | undefined,
      skipPreprocessing: process.env.METAHUMAN_SKIP_PREPROCESSING === '1',
      cutoff: cfg.datasetCutoff, username, signal,
      reviewedDataset: cfg.reviewedDataset,
    }, { settings })
    const manifest = JSON.parse(readPersonalizationArtifact(username, dataset.manifestPath))
    Object.assign(summary, { status: 'training', datasetId: dataset.datasetId, trainingSamples: dataset.sampleCount,
      evaluationSamples: dataset.evaluationCount, cutoff: manifest.cutoff })
    writePrivateJsonAtomically(summaryPath, summary)
    signal?.throwIfAborted()
    await withMaterializedPersonalizationDataset(username, dataset, async ({ trainingPath, evaluationPath, manifestPath }) => {
      if (method === 'local-lora') {
        await runLocalTraining({
          workDirectory, outputDirectory: candidateDirectory, trainingPath,
          evaluationPath, configPath, manifestPath, signal,
        })
      } else {
        const remote = await runRemoteTraining({
          DATE_STR: date, RUN_LABEL: runLabel, run_id: runLabel, WORK_LOCAL: workDirectory, OUT_ROOT: outputRoot,
          FINAL_ADAPTER_DIR: candidateDirectory, RAW_DATA_FILE: trainingPath, CLEAN_DATA_FILE: trainingPath,
          EVAL_DATA_FILE: evaluationPath, DATASET_MANIFEST_FILE: manifestPath,
          CONFIG_FILE: configPath, SUMMARY_FILE: path.join(workDirectory, 'run-summary.json'),
          samples_used: dataset.sampleCount, username, signal,
        })
        Object.assign(summary, { podId: remote.pod_id, podTerminated: remote.terminated })
        if (!remote.training_success) throw new Error(remote.error ?? 'Remote training failed')
      }
    })
    const candidate = await verifyTrainingCandidate(candidateDirectory, {
      datasetId: dataset.datasetId, baseModel: cfg.base_model, configPath: frozenConfigCopy,
      evaluationSha256: manifest.evaluation.sha256, requireGguf: cfg.gguf_conversion.enabled,
      ggufArtifact: cfg.gguf_conversion.artifact === 'adapter' ? 'adapter.gguf' : 'model.gguf',
    })
    Object.assign(summary, {
      status: candidate.qualityGate === 'passed' ? 'candidate' : 'rejected', qualityGate: candidate.qualityGate,
      baselineLoss: candidate.baselineLoss, candidateLoss: candidate.candidateLoss, finishedAt: new Date().toISOString(),
    })
    writePrivateJsonAtomically(summaryPath, summary)
    console.log('[full-cycle] Candidate saved for review: ' + candidateDirectory)
    console.log('[full-cycle] Quality gate: ' + candidate.qualityGate + '; serving validation and activation review required')
  } catch (error) {
    Object.assign(summary, { status: signal?.aborted ? 'cancelled' : 'failed', error: (error as Error).message, finishedAt: new Date().toISOString() })
    writePrivateJsonAtomically(summaryPath, summary)
    throw error
  }
}

export function parseTrainingArguments(args: string[]): {
  username: string; overrides: Partial<TrainingLaunchConfig>; modeFilter?: CognitiveMode
} {
  let username = ''
  const overrides: Partial<TrainingLaunchConfig> = {}
  let modeFilter: CognitiveMode | undefined
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--') continue
    if (argument === '--monthly') { overrides.monthly_training = true; continue }
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + argument)
    if (argument === '--username') username = value
    else if (argument === '--base-model') overrides.base_model = value
    else if (argument === '--max') overrides.max_samples = value === 'all' ? null : parsePositiveInteger(value, '--max')
    else if (argument === '--mode') modeFilter = parseCognitiveMode(value, '--mode')
    else if (argument === '--days-recent') {
      overrides.days_recent = parsePositiveInteger(value, '--days-recent')
      overrides.monthly_training = true
    } else if (argument === '--old-samples') {
      const count = Number(value)
      if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) throw new Error('--old-samples must be an integer from 0 to 1000000')
      overrides.old_samples = count
      overrides.monthly_training = true
    } else throw new Error('Unknown training argument: ' + argument)
  }
  if (!username.trim()) throw new Error('--username is required')
  return { username, overrides, modeFilter }
}

export async function runTrainingEntryPoint(method: TrainingMethod, args = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help')) {
    console.log('Training options: --username NAME [--base-model MODEL] [--max N|all] [--mode dual|agent|emulation|environment] [--monthly] [--days-recent N] [--old-samples N]')
    console.log('Jobs use the same Core launcher and saved settings as Training Wizard. Review candidates in Training History.')
    return
  }
  const options = parseTrainingArguments(args)
  const user = requireUserInfo(options.username)
  await withUserContext(user, async () => {
    if (process.env.METAHUMAN_TRAINING_CONFIG_PATH) {
      const { configPath: admittedConfigPath } = resolveAdmittedTrainingConfigPath(options.username)
      const name: TrainingProcessName = method === 'local-lora' ? 'full-cycle-local' : method === 'fine-tune' ? 'fine-tune-cycle' : 'full-cycle'
      const controller = new AbortController()
      const onCancel = () => {
        if (controller.signal.aborted) return
        controller.abort(new Error('Training was cancelled'))
        // Also stop converter/reload grandchildren. The worker retains control of remote cleanup.
        try { process.kill(-process.pid, 'SIGTERM') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      process.on('SIGTERM', onCancel)
      process.on('SIGINT', onCancel)
      const admittedConfig = JSON.parse(fs.readFileSync(admittedConfigPath, 'utf8'))
      const automatic = admittedConfig.automaticAdmission
      const checkAdmission = () => {
        if (!automatic) return
        try {
          const session = readSleepRuntimeState().currentSession
          if (!Number.isFinite(Date.parse(automatic.deadline)) || Date.now() >= Date.parse(automatic.deadline)
              || !session || session.id !== automatic.sessionId || session.state !== 'running'
              || session.username !== options.username || session.currentStageId !== 'train-personalization') onCancel()
        } catch (error) {
          console.error('[full-cycle] Automatic admission could not be verified: ' + (error as Error).message)
          onCancel()
        }
      }
      checkAdmission()
      const admissionTimer = automatic ? setInterval(checkAdmission, 1000) : undefined
      try {
        await runPersonalizationCycle(options.username, method, controller.signal)
        controller.signal.throwIfAborted()
        finalizeTrainingProcess(name, process.pid, { status: 'completed', exitCode: 0 })
      } catch (error) {
        finalizeTrainingProcess(name, process.pid, { status: controller.signal.aborted ? 'cancelled' : 'failed', exitCode: 1, error: (error as Error).message })
        throw error
      } finally {
        if (admissionTimer) clearInterval(admissionTimer)
        process.removeListener('SIGTERM', onCancel)
        process.removeListener('SIGINT', onCancel)
      }
      return
    }
    const profile = readProfileTrainingConfig(options.username)
    const runpod = method === 'local-lora' ? undefined : loadRunpodConfig(options.username)
    const trainingTarget = profile.trainingTarget ?? 'llama-cpp'
    if (trainingTarget !== 'llama-cpp' && trainingTarget !== 'ollama') throw new Error('Unsupported training target: ' + String(trainingTarget))
    const launch = launchTrainingJob(options.username, {
      method, trainingTarget,
      trainingConfig: buildCliTrainingConfig(trainingLaunchConfigForProfile(options.username, options.overrides), options.modeFilter),
      runpodConfig: runpod ? { apiKey: runpod.apiKey ?? '', templateId: runpod.templateId ?? '', gpuType: runpod.gpuType ?? '' } : undefined,
      advancedSettings: { enableS3Upload: false, enablePreprocessing: true },
    })
    if (!launch.success) throw new Error(launch.error)
    console.log(launch.message + ' (PID ' + launch.pid + '). Track or cancel it in Training Wizard.')
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runTrainingEntryPoint('remote-lora').catch(error => { console.error('[full-cycle] failed:', error); process.exitCode = 1 })
}
