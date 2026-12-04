/** Manual finite training cycle for owner-reviewed Environment specialists. */
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import {
  compareEnvironmentSpecialistReports, getProfilePaths, getTargetUser, getUserByUsername,
  promoteEnvironmentSpecialist, resolveModelForCognitiveMode, withUserContext,
} from '@metahuman/core'

import {
  ACTION_SELECTOR_DIRECTORY,
  REPOSITORY_ROOT,
  runChildProcess,
  sha256,
  withProcessAbortSignal,
} from '../../training/environment-action-selector/corpus.js'
import { EVALUATION_CASES } from '../../training/environment-action-selector/generate-training-data.js'
import {
  SLIM_TRIAGE_SYSTEM_HEADER,
  buildTriageRecords,
} from '../../training/environment-action-selector/triage-contract.js'
import { main as train } from '../../training/environment-action-selector/train.js'
import { main as score } from '../../training/environment-action-selector/score-development.js'
import { main as exportLora } from '../../training/environment-action-selector/export-merged.js'
import { activateReviewedLora, withTrainingGpuCapacity } from '../../training/environment-action-selector/serve-promotion.js'

type Specialist = 'intent' | 'task'
interface CycleResult {
  specialist: Specialist
  outputContract?: 'slim-triage-v1'
  baseModel: string
  root: string
  reviewedDataDigest: string
  frozenEvaluationDigest: string
  currentModelId: string
  previousPath: string
  endpoint: string
  currentReport: string
  candidateReport: string
  artifact: string
  comparison: ReturnType<typeof compareEnvironmentSpecialistReports>
  promotedModelId: string | null
}
const TRAINING_ROOT = resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training')
const EVALUATOR = resolve(ACTION_SELECTOR_DIRECTORY, 'evaluate_qwen_checkpoint.py')
const FROZEN_EVALUATION = resolve(ACTION_SELECTOR_DIRECTORY, 'specialist-evaluation.jsonl')
const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/

async function run(command: string, arguments_: string[], signal?: AbortSignal): Promise<void> {
  await runChildProcess({
    command,
    args: arguments_,
    cwd: REPOSITORY_ROOT,
    env: process.env,
    label: command,
    signal,
  })
}

async function evaluate(
  root: string,
  label: 'candidate' | 'current',
  adapter: string,
  config: string,
  records: string,
  signal?: AbortSignal,
): Promise<string> {
  const predictions = resolve(root, `${label}-predictions.jsonl`)
  const report = resolve(root, `${label}-evaluation.json`)
  await run(resolve(REPOSITORY_ROOT, 'venv/bin/python'), [EVALUATOR,
    '--split', 'evaluation', '--data', records, '--adapter', adapter,
    '--config', config, '--output', predictions], signal)
  await score(['--root', root, '--predictions', predictions, '--records', records, '--output', report])
  return report
}

function detectReviewedContract(
  specialist: Specialist,
  reviewedLines: string[],
): { slimTriage: boolean; promptDistill: boolean } {
  if (specialist !== 'intent') return { slimTriage: false, promptDistill: false }
  let slimCount = 0
  let legacyCount = 0
  let distilledCount = 0
  for (const line of reviewedLines) {
    const parsed = JSON.parse(line) as { system?: string; output?: string; metadata?: { outputContract?: string } }
    const outputObj = typeof parsed.output === 'string' ? JSON.parse(parsed.output) : null
    const isSlim = parsed.metadata?.outputContract === 'slim-triage-v1'
      || Boolean(outputObj && typeof outputObj === 'object' && !Array.isArray(outputObj) && 'route' in outputObj)
    if (isSlim) {
      slimCount += 1
      if (parsed.system?.trim() === SLIM_TRIAGE_SYSTEM_HEADER) distilledCount += 1
    } else {
      legacyCount += 1
    }
  }
  if (slimCount > 0 && legacyCount > 0) {
    throw new Error('Reviewed intent training data mixes slim-triage-v1 and legacy intent records')
  }
  return {
    slimTriage: slimCount > 0,
    promptDistill: slimCount > 0 && distilledCount === slimCount,
  }
}

/** Native training identity follows the selected exported adapter, including reviewed cycles. */
export async function readSelectedTrainingSource(current: { adapters: string[]; baseModel?: string }) {
  const artifact = current.adapters[0]
  if (!artifact) throw new Error('Active model has no comparable PEFT adapter')
  // Both maintained exporters place the GGUF under <stage>/<export>/adapter-gguf/.
  const stage = dirname(dirname(dirname(artifact)))
  const adapter = resolve(stage, 'adapter')
  const provenance = JSON.parse(await readFile(resolve(stage, 'run-provenance.json'), 'utf8'))
  const config = JSON.parse(await readFile(resolve(stage, 'training-config.json'), 'utf8'))
  const native = JSON.parse(await readFile(resolve(adapter, 'adapter_config.json'), 'utf8'))
  const baseModel = provenance.baseModel
  if (baseModel !== current.baseModel || config.base_model !== baseModel
    || native.base_model_name_or_path !== baseModel) {
    throw new Error('Selected adapter and native training base provenance disagree')
  }
  return { adapter, baseModel: baseModel as string }
}

async function runSpecialist(
  username: string,
  specialist: Specialist,
  reviewedFile: string,
  evaluation: string[],
  runLabel: string,
  signal?: AbortSignal,
): Promise<CycleResult | null> {
  signal?.throwIfAborted()
  const reviewed = await readFile(reviewedFile, 'utf8')
  const reviewedLines = reviewed.trim().split('\n').filter(Boolean)
  if (!reviewedLines.length) return null
  const { slimTriage, promptDistill } = detectReviewedContract(specialist, reviewedLines)
  const role = specialist === 'intent' ? 'orchestrator' : 'environmentActionSelector'
  const current = resolveModelForCognitiveMode('environment', role, username)
  const { adapter: currentAdapter, baseModel } = await readSelectedTrainingSource(current)

  const root = resolve(TRAINING_ROOT, `${specialist}-reviewed-${runLabel}`)
  const evaluated = slimTriage
    ? (await buildTriageRecords(EVALUATION_CASES, { promptDistill })).map(record => JSON.stringify({
        ...record,
        metadata: { ...record.metadata, specialist: 'intent', outputContract: 'slim-triage-v1' },
      }))
    : evaluation.filter(line => JSON.parse(line).metadata.specialist === specialist)
  if (!evaluated.length) throw new Error(`${specialist}: frozen evaluation has no records`)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  const records = resolve(root, 'frozen-evaluation.jsonl')
  await writeFile(records, `${evaluated.join('\n')}\n`, { mode: 0o600 })
  await chmod(records, 0o600)
  await train(['--specialist', specialist, '--base-model', baseModel, '--reviewed-data', reviewedFile, '--output', root], signal)

  const config = resolve(root, 'reviewed/training-config.json')
  const candidateAdapter = resolve(root, 'reviewed/adapter')
  const currentReport = await evaluate(root, 'current', currentAdapter, config, records, signal)
  const candidateReport = await evaluate(root, 'candidate', candidateAdapter, config, records, signal)
  await exportLora(['--root', root, '--lora-only'], signal)
  const artifact = resolve(root, 'reviewed/merged-gguf/adapter-gguf/adapter.F16.gguf')
  await access(artifact)
  const comparison = compareEnvironmentSpecialistReports(
    JSON.parse(await readFile(currentReport, 'utf8')),
    JSON.parse(await readFile(candidateReport, 'utf8')),
  )
  const previousPath = current.adapters[0]
  const endpoint = current.options.endpoint
  if (typeof previousPath !== 'string' || typeof endpoint !== 'string') {
    throw new Error(`${specialist}: active shared-server LoRA binding is incomplete`)
  }
  const result: CycleResult = {
    specialist,
    ...(slimTriage ? { outputContract: 'slim-triage-v1' as const } : {}),
    baseModel, root, reviewedDataDigest: sha256(reviewed),
    frozenEvaluationDigest: sha256(evaluated), currentModelId: current.id,
    previousPath, endpoint, currentReport, candidateReport, artifact, comparison,
    promotedModelId: null,
  }
  const cycleResultPath = resolve(root, 'cycle-result.json')
  await writeFile(cycleResultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
  await chmod(cycleResultPath, 0o600)
  return result
}

export async function runTraining(
  options: { username?: string; specialist?: string } = {},
  externalSignal?: AbortSignal,
): Promise<void> {
  const lockedUsername = process.env.MH_TRIGGER_USERNAME?.trim() || undefined
  const requestedUsername = options.username?.trim() || undefined
  if (requestedUsername && lockedUsername && requestedUsername !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user')
  }
  const username = lockedUsername ?? requestedUsername
  if (username !== undefined && !USERNAME_PATTERN.test(username)) {
    throw new Error(`Invalid username format: ${username}`)
  }
  const user = getTargetUser(username ? { username } : undefined)
  if (!user) throw new Error('An authenticated profile is required')
  if (!USERNAME_PATTERN.test(user.username)) {
    throw new Error(`Invalid username format: ${user.username}`)
  }
  const account = getUserByUsername(user.username)
  if (!account || account.role !== 'owner') {
    throw new Error(`Environment specialist training requires an owner account (user "${user.username}" is not an owner)`)
  }
  const specialistOption = options.specialist ?? 'all'
  if (!['all', 'intent', 'task'].includes(specialistOption ?? '')) throw new Error('--specialist must be intent, task, or all')
  await withProcessAbortSignal(externalSignal, async signal => {
    await withUserContext(user, async () => {
      await run(process.execPath, ['--import', 'tsx',
        resolve(REPOSITORY_ROOT, 'scripts/environment-training-bank.ts'), 'export', '--username', user.username], signal)
      const directory = resolve(getProfilePaths(user.username).out, 'environment-action-selector/reviewed')
      const evaluation = (await readFile(FROZEN_EVALUATION, 'utf8')).trim().split('\n').filter(Boolean)
      const runLabel = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
      const specialists: Specialist[] = specialistOption === 'all' ? ['intent', 'task'] : [specialistOption as Specialist]
      const approved = await Promise.all(specialists.map(async specialist => ({
        specialist, file: resolve(directory, `${specialist}.jsonl`),
        contents: await readFile(resolve(directory, `${specialist}.jsonl`), 'utf8'),
      })))
      const ready = approved.filter(value => value.contents.trim())
      const results = await (ready.length ? withTrainingGpuCapacity(async () => {
        const completed: CycleResult[] = []
        for (const { specialist, file } of ready) {
          signal.throwIfAborted()
          const result = await runSpecialist(user.username, specialist, file, evaluation, runLabel, signal)
          if (result) completed.push(result)
        }
        return completed
      }) : Promise.resolve([] as CycleResult[]))
      for (const result of results) {
        signal.throwIfAborted()
        if (!result.comparison.promote) continue
        result.promotedModelId = await activateReviewedLora({
          baseModel: result.baseModel, previousPath: result.previousPath, nextPath: result.artifact, endpoint: result.endpoint,
          commit: () => promoteEnvironmentSpecialist({ username: user.username,
            specialist: result.specialist, previousModelId: result.currentModelId,
            artifactPath: result.artifact, run: result.root.split('/').at(-1)!,
            currentReport: result.currentReport, evaluationReport: result.candidateReport }),
        })
        const cycleResultPath = resolve(result.root, 'cycle-result.json')
        await writeFile(cycleResultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
        await chmod(cycleResultPath, 0o600)
      }
      console.log(JSON.stringify({ username: user.username, results }, null, 2))
    })
  })
}
