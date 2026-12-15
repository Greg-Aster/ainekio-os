/** Manual finite training cycle for owner-reviewed Environment specialists. */
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import {
  compareEnvironmentSpecialistReports, getProfilePaths, getTargetUser, getUserByUsername,
  promoteEnvironmentSpecialist, promoteSleepSpecialistLoraCandidate,
  resolveModelForCognitiveMode, withUserContext,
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

export type Specialist = 'intent' | 'task' | 'tool-loop'
type ToolLoopComparison = {
  promote: boolean
  noRegression: boolean
  improves: boolean
  latencyMeasurement: string
}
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
  comparison: ReturnType<typeof compareEnvironmentSpecialistReports> | ToolLoopComparison
  promotedModelId: string | null
}
const TRAINING_ROOT = resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training')
const EVALUATOR = resolve(ACTION_SELECTOR_DIRECTORY, 'evaluate_qwen_checkpoint.py')
const FROZEN_EVALUATION = resolve(ACTION_SELECTOR_DIRECTORY, 'specialist-evaluation.jsonl')
const TOOL_LOOP_TRAINER = resolve(ACTION_SELECTOR_DIRECTORY, 'train_tool_loop.py')
const TOOL_LOOP_EVALUATOR = resolve(ACTION_SELECTOR_DIRECTORY, 'evaluate_tool_loop.py')
const TOOL_LOOP_EXPORTER = resolve(ACTION_SELECTOR_DIRECTORY, 'export-merged-gguf.py')
const FROZEN_TOOL_LOOP_EVALUATION = resolve(ACTION_SELECTOR_DIRECTORY, 'tool-loop-evaluation.jsonl')
const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/

export function resolveSpecialistTrainingRole(specialist: Specialist): 'orchestrator' | 'environmentActionSelector' | 'persona' {
  if (specialist === 'intent') return 'orchestrator'
  if (specialist === 'tool-loop') return 'persona'
  return 'environmentActionSelector'
}

function selectSpecialistAdapterPath(current: { adapters: string[]; metadata?: Record<string, unknown> }): string | undefined {
  if (current.metadata?.specialist === 'tool-loop') {
    const artifactPath = typeof current.metadata.artifactPath === 'string' ? current.metadata.artifactPath : undefined
    if (artifactPath && current.adapters.includes(artifactPath)) return artifactPath
    const personaLoraPath = typeof current.metadata.personaLoraPath === 'string' ? current.metadata.personaLoraPath : undefined
    const specialistAdapter = current.adapters.find(candidate => candidate !== personaLoraPath)
    if (specialistAdapter) return specialistAdapter
  }
  return current.adapters[0]
}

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
export async function readSelectedTrainingSource(current: { adapters: string[]; baseModel?: string; metadata?: Record<string, unknown> }) {
  const artifact = selectSpecialistAdapterPath(current)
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

function compareToolLoopEvaluationReports(
  currentReport: Record<string, unknown>,
  candidateReport: Record<string, unknown>,
): ToolLoopComparison {
  const currentTurns = (currentReport.teacherForcedTurns ?? {}) as Record<string, any>
  const candidateTurns = (candidateReport.teacherForcedTurns ?? {}) as Record<string, any>
  const incumbentScore = Number(currentTurns?.primaryToolAndKeyArgsMatch?.rate ?? 0)
  const candidateScore = Number(candidateTurns?.primaryToolAndKeyArgsMatch?.rate ?? 0)
  const grammarValidRate = Number(candidateTurns?.xmlAndGrammarValid?.rate ?? 0)
  const currentSim = (currentReport.closedLoopSimulation ?? {}) as Record<string, any>
  const candidateSim = (candidateReport.closedLoopSimulation ?? {}) as Record<string, any>
  const simOk = typeof candidateSim.total === 'number' && candidateSim.total > 0
    ? Number(candidateSim.passed ?? 0) >= Number(currentSim.passed ?? 0)
    : true
  const noRegression = grammarValidRate === 1.0 && candidateScore >= incumbentScore && simOk
  const improves = candidateScore > incumbentScore
    || (typeof candidateSim.passed === 'number' && typeof currentSim.passed === 'number' && candidateSim.passed > currentSim.passed)
  return {
    promote: noRegression && improves,
    noRegression,
    improves,
    latencyMeasurement: 'Evaluated on frozen tool-loop-evaluation.jsonl + closed-loop simulation',
  }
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
  const role = resolveSpecialistTrainingRole(specialist)
  const current = resolveModelForCognitiveMode('environment', role, username)
  if (specialist === 'tool-loop' && current.metadata?.specialist !== 'tool-loop') {
    throw new Error('Active environment persona model does not carry a tool-loop specialist adapter')
  }
  const { adapter: currentAdapter, baseModel } = await readSelectedTrainingSource(current)
  const previousPath = selectSpecialistAdapterPath(current)
  const endpoint = current.options.endpoint
  if (typeof previousPath !== 'string' || typeof endpoint !== 'string') {
    throw new Error(`${specialist}: active shared-server LoRA binding is incomplete`)
  }

  const root = resolve(TRAINING_ROOT, `${specialist}-reviewed-${runLabel}`)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)

  if (specialist === 'tool-loop') {
    const toolLoopEvalRaw = await readFile(FROZEN_TOOL_LOOP_EVALUATION, 'utf8')
    const toolLoopEvalLines = toolLoopEvalRaw.trim().split('\n').filter(Boolean)
    if (!toolLoopEvalLines.length) throw new Error('tool-loop: frozen evaluation has no records')
    const stagedData = resolve(root, 'tool-loop-development.jsonl')
    const stagedManifest = resolve(root, 'tool-loop.manifest.json')
    const parsedRows = reviewedLines.map(line => JSON.parse(line) as Record<string, unknown>)
    await writeFile(stagedData, `${reviewedLines.join('\n')}\n`, { mode: 0o600 })
    await chmod(stagedData, 0o600)
    await writeFile(stagedManifest, `${JSON.stringify({
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      developmentCount: parsedRows.length,
      developmentDigest: sha256(parsedRows),
    }, null, 2)}\n`, { mode: 0o600 })
    await chmod(stagedManifest, 0o600)

    const candidateAdapter = resolve(root, 'reviewed/adapter')
    await run(resolve(REPOSITORY_ROOT, 'venv/bin/python'), [
      TOOL_LOOP_TRAINER,
      '--data', stagedData,
      '--manifest', stagedManifest,
      '--base-model', baseModel,
      '--output', candidateAdapter,
    ], signal)

    const currentReport = resolve(root, 'current-evaluation.json')
    const candidateReport = resolve(root, 'candidate-evaluation.json')
    await run(resolve(REPOSITORY_ROOT, 'venv/bin/python'), [
      TOOL_LOOP_EVALUATOR,
      '--data', FROZEN_TOOL_LOOP_EVALUATION,
      '--base-model', baseModel,
      '--adapter', currentAdapter,
      '--output', currentReport,
    ], signal)
    await run(resolve(REPOSITORY_ROOT, 'venv/bin/python'), [
      TOOL_LOOP_EVALUATOR,
      '--data', FROZEN_TOOL_LOOP_EVALUATION,
      '--base-model', baseModel,
      '--adapter', candidateAdapter,
      '--output', candidateReport,
    ], signal)

    const exportDir = resolve(root, 'reviewed/merged-gguf')
    await run(resolve(REPOSITORY_ROOT, 'venv/bin/python'), [
      TOOL_LOOP_EXPORTER,
      '--adapter', candidateAdapter,
      '--output', exportDir,
      '--lora-only',
    ], signal)
    const artifact = resolve(exportDir, 'adapter-gguf/adapter.F16.gguf')
    await access(artifact)
    const comparison = compareToolLoopEvaluationReports(
      JSON.parse(await readFile(currentReport, 'utf8')) as Record<string, unknown>,
      JSON.parse(await readFile(candidateReport, 'utf8')) as Record<string, unknown>,
    )
    const result: CycleResult = {
      specialist,
      baseModel, root, reviewedDataDigest: sha256(reviewed),
      frozenEvaluationDigest: sha256(toolLoopEvalLines), currentModelId: current.id,
      previousPath, endpoint, currentReport, candidateReport, artifact, comparison,
      promotedModelId: null,
    }
    const cycleResultPath = resolve(root, 'cycle-result.json')
    await writeFile(cycleResultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    await chmod(cycleResultPath, 0o600)
    return result
  }

  const { slimTriage, promptDistill } = detectReviewedContract(specialist, reviewedLines)
  const evaluated = slimTriage
    ? (await buildTriageRecords(EVALUATION_CASES, { promptDistill })).map(record => JSON.stringify({
        ...record,
        metadata: { ...record.metadata, specialist: 'intent', outputContract: 'slim-triage-v1' },
      }))
    : evaluation.filter(line => JSON.parse(line).metadata.specialist === specialist)
  if (!evaluated.length) throw new Error(`${specialist}: frozen evaluation has no records`)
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
  if (!['all', 'intent', 'task', 'tool-loop'].includes(specialistOption ?? '')) {
    throw new Error('--specialist must be intent, task, tool-loop, or all')
  }
  await withProcessAbortSignal(externalSignal, async signal => {
    await withUserContext(user, async () => {
      await run(process.execPath, ['--import', 'tsx',
        resolve(REPOSITORY_ROOT, 'scripts/environment-training-bank.ts'), 'export', '--username', user.username], signal)
      const profilePaths = getProfilePaths(user.username)
      const directory = resolve(profilePaths.out, 'environment-action-selector/reviewed')
      const evaluation = (await readFile(FROZEN_EVALUATION, 'utf8')).trim().split('\n').filter(Boolean)
      const runLabel = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
      const specialists: Specialist[] = specialistOption === 'all' ? ['intent', 'task', 'tool-loop'] : [specialistOption as Specialist]
      const approved = await Promise.all(specialists.map(async specialist => {
        const reviewedPath = resolve(directory, `${specialist}.jsonl`)
        let contents = ''
        try {
          contents = await readFile(reviewedPath, 'utf8')
        } catch {
          contents = ''
        }
        if (specialist === 'tool-loop' && !contents.trim()) {
          const verifiedPath = resolve(profilePaths.memory, 'training/environment/verified-tool-loop.jsonl')
          try {
            const verifiedContents = await readFile(verifiedPath, 'utf8')
            if (verifiedContents.trim()) {
              return { specialist, file: verifiedPath, contents: verifiedContents }
            }
          } catch {
            // No verified live tool-loop episodes yet.
          }
        }
        return { specialist, file: reviewedPath, contents }
      }))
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
        if (result.specialist === 'tool-loop') {
          result.promotedModelId = await activateReviewedLora({
            baseModel: result.baseModel, previousPath: result.previousPath, nextPath: result.artifact, endpoint: result.endpoint,
            commit: async () => {
              const promoted = await promoteSleepSpecialistLoraCandidate({
                username: user.username,
                slot: 'tool-loop',
                runLabel: result.root.split('/').at(-1)!,
                adapterPath: result.artifact,
                baseModel: result.baseModel,
                liveDigest: result.reviewedDataDigest,
                evaluationMetrics: {
                  currentReport: result.currentReport,
                  candidateReport: result.candidateReport,
                  comparison: result.comparison,
                },
              })
              return promoted.modelId
            },
          })
        } else {
          const legacySpecialist: 'intent' | 'task' = result.specialist
          result.promotedModelId = await activateReviewedLora({
            baseModel: result.baseModel, previousPath: result.previousPath, nextPath: result.artifact, endpoint: result.endpoint,
            commit: () => promoteEnvironmentSpecialist({ username: user.username,
              specialist: legacySpecialist, previousModelId: result.currentModelId,
              artifactPath: result.artifact, run: result.root.split('/').at(-1)!,
              currentReport: result.currentReport, evaluationReport: result.candidateReport }),
          })
        }
        const cycleResultPath = resolve(result.root, 'cycle-result.json')
        await writeFile(cycleResultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
        await chmod(cycleResultPath, 0o600)
      }
      console.log(JSON.stringify({ username: user.username, results }, null, 2))
    })
  })
}
