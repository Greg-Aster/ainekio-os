import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { validateEnvironmentSelectorOutput } from '@metahuman/core'
import { getNode, parseEnvironmentIntentRouting, isPlanningDelegation, ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA, parseAutonomyContext, AUTONOMY_CONTEXT_JSON_SCHEMA } from '@metahuman/core/nodes'
import { ACTION_SELECTOR_DIRECTORY, REPOSITORY_ROOT, loadPriorEvaluationEvidence, sha256 } from './corpus.js'
import { cases, observation, TIME, type IntentRequirements, type CaseSplit, type SpecialistCase } from './development-cases.js'
import './intent-cases.js'
import './task-cases.js'
import './intent-expanded-cases.js'
import './task-expanded-cases.js'
import './intent-tool-cases.js'
import './posture-cases.js'
import './goal-cases.js'
import './task-contrast-cases.js'
import './task-binding-cases.js'
import './vision-cases.js'
import './refinement-cases.js'
import './vision-continuation-cases.js'
import './speech-program-cases.js'
import './planner-boundary-cases.js'
import './speech-action-boundary-cases.js'
import './quoted-imperative-cases.js'
import './locomotion-cases.js'
import './intent-memory-cases.js'
import './intent-autonomy-context-cases.js'
import './intent-perception-cases.js'
import './embodied-enactment-cases.js'
import { migrateLocomotionReference, refreshLocomotionFixture } from './locomotion-contract.js'

export const DEVELOPMENT_CASES = cases.filter(item => item.split === 'development')
export const REGRESSION_CASES = cases.filter(item => item.split === 'regression')
export const REGRESSION_RECORDS_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'specialist-regression.jsonl')
export const EVALUATION_CASES = cases.filter(item => item.split === 'evaluation')
export const DEVELOPMENT_RECORDS_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'development-training.jsonl')
export const DEVELOPMENT_MANIFEST_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'development-training.manifest.json')
export const EVALUATION_RECORDS_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'specialist-evaluation.jsonl')
export const DEVELOPMENT_FOLD_COUNT = 4
export interface ActionSelectorTrainingRecord {
  system: string
  user: string
  output: string
  // Original program oracle retained outside model input for larger-planner contract tests.
  plannerReferenceOutput?: string
  jsonSchema: Record<string, unknown>
  metadata: {
    recordId: string; sourceCaseId: string; specialist: 'intent' | 'task'; sourceSplit: CaseSplit
    developmentFold: number; suite: string; risk: string; instructionIndex: number
    contextVariation: string; systemOwned: true; contextRequirements?: IntentRequirements; responseOptional?: true
    inputSource?: 'user' | 'autonomy'
    outputContract?: 'autonomy-context'
  }
}
export const SPECIALIST_GRAPH_PROMPTS_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'specialist-graph-prompts.json')

async function loadLegacySpecialistPrompts(): Promise<{
  environmentMode: Record<string, Record<string, any>>
  autonomyController: Record<string, Record<string, any>>
}> {
  return JSON.parse(await readFile(SPECIALIST_GRAPH_PROMPTS_PATH, 'utf8'))
}

export async function loadGraphProperties(inputSource: 'user' | 'autonomy' = 'user') {
  const graph = JSON.parse(await readFile(resolve(REPOSITORY_ROOT, 'etc/cognitive-graphs',
    'environment-mode.json'), 'utf8'))
  let legacy: Awaited<ReturnType<typeof loadLegacySpecialistPrompts>> | undefined
  const entries = await Promise.all(['3', 'intent-orchestrator'].map(async id => {
    let saved = graph.nodes.find((node: any) => node.id === id)?.data.properties
    if (!saved) {
      legacy ??= await loadLegacySpecialistPrompts()
      saved = legacy.environmentMode[id]
    }
    const properties = inputSource === 'autonomy' ? { ...saved,
      systemPrompt: saved?.autonomySystemPrompt,
      ...(id === 'intent-orchestrator' ? { userPromptTemplate: saved?.autonomyUserPromptTemplate } : {}),
    } : saved
    if (!properties?.systemPrompt) throw new Error(`Missing active graph prompt: ${id}`)
    return [id, properties] as const
  }))
  return Object.fromEntries(entries)
}
export async function loadActiveSelectorPrompt(): Promise<string> {
  return (await loadGraphProperties())['3'].systemPrompt.trim()
}
// Typed synthetic annotations only. Runtime interpretation stays with the LLM.
function visualTaskReference(source: SpecialistCase, expected: Record<string, any>): boolean {
  if (source.specialist !== 'task' || (!expected.taskDecision && !expected.program)) return false
  return expected.taskDecision?.requiredCompletionBasis === 'visual_observation'
    || source.taskEvidence?.kind === 'vision_acquisition'
    || (Array.isArray(source.routes.taskContext) && source.routes.taskContext.includes('vision'))
    || source.visualTask === true
    || (expected.program?.steps ?? []).some((step: any) => step.kind === 'vision'
      || step.action?.type === 'captureImage')
}
function variationsForInstruction(source: SpecialistCase, instructionIndex: number): string[] {
  if (source.specialist === 'intent') {
    return source.responseOptional && source.split === 'development' ? ['with-response'] : ['clean']
  }
  const baseObs = (source.inputs as any)?.observation ?? observation()
  const originalExpected = structuredClone(source.targets?.[instructionIndex] ?? source.expected)
  const migrated = migrateLocomotionReference(originalExpected).output
  const isVisualDelegate = visualTaskReference(source, migrated)
  const isNullOrDelegated = isVisualDelegate || Boolean(migrated.delegatePlanning)
    || (migrated.program === null && !migrated.executionDisposition)
  if (isNullOrDelegated) return ['clean']
  const hasExpressions = Array.isArray(baseObs?.capabilities?.expressionLibrary) && baseObs.capabilities.expressionLibrary.length > 0
  const usesExpression = (migrated.program?.steps ?? []).some((step: any) => step.action?.type === 'faceExpression')
  return hasExpressions && usesExpression
    ? ['clean', 'reordered', 'opaque-identifiers']
    : ['clean', 'reordered']
}

export const PROMPT_DISTILLED_SPECIALIST_HEADERS = {
  'intent': 'Role: environment_intent_specialist',
  'autonomy-context': 'Role: autonomy_context_specialist',
  'task': 'Role: environment_task_specialist',
} as const

export interface BuildRecordsOptions {
  promptDistill?: boolean
}

export async function buildDevelopmentRecords(
  selected: SpecialistCase[] = DEVELOPMENT_CASES,
  options: BuildRecordsOptions = {},
): Promise<ActionSelectorTrainingRecord[]> {
  const properties = await loadGraphProperties()
  const autonomyProperties = await loadGraphProperties('autonomy')
  const autonomyGraph = JSON.parse(await readFile(resolve(REPOSITORY_ROOT, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'), 'utf8'))
  const contextSelector = autonomyGraph.nodes.find((node: any) => node.id === 'intent-orchestrator')?.data.properties
    ?? (await loadLegacySpecialistPrompts()).autonomyController['intent-orchestrator']
  const records: ActionSelectorTrainingRecord[] = []
  const builder = getNode('environment_context_builder')!
  for (const source of selected) {
    const graphProperties = source.inputSource === 'autonomy' ? autonomyProperties : properties
    for (const [instructionIndex, instruction] of source.instructions.entries()) {
      const variations = variationsForInstruction(source, instructionIndex)
      for (const variation of variations) {
      const inputs = { observation: observation(), ...structuredClone(source.inputs ?? {}) } as any
      const originalExpected = structuredClone(source.targets?.[instructionIndex] ?? source.expected)
      const expected = source.specialist === 'task' ? migrateLocomotionReference(originalExpected).output : originalExpected
      if (source.specialist === 'task') refreshLocomotionFixture(inputs)
      if (source.specialist === 'intent') expected.taskPlanner ??= expected.taskContext?.includes('vision') ? 'vision' : 'specialist'
      if (variation === 'with-response') {
        expected.needsResponse = true
        expected.conversationContext = ['persona.personality']
      }
      const selectedRoutes = structuredClone(source.routes)
      if (variation === 'reordered') {
        inputs.observation.capabilities.actions.reverse()
        inputs.observation.capabilities.expressionLibrary?.reverse()
        // Vision operations are advertised in recognition state. Removing that
        // selected evidence would change the interface, not just reorder it.
        if (source.split !== 'regression' && Array.isArray(selectedRoutes.taskContext)
          && !inputs.observation.state?.recognition) {
          selectedRoutes.taskContext = selectedRoutes.taskContext.filter(entry => entry !== 'environment')
        }
      }
      if (variation === 'opaque-identifiers') {
        const library = inputs.observation.capabilities.expressionLibrary ?? []
        const remap = Object.fromEntries(library.map((entry: any, index: number) => [
          entry.name,
          `${source.split === 'development' ? 'k' : 'z'}${(index * 7 + instructionIndex * 11 + source.fold * 13) % 97}`,
        ]))
        inputs.observation.capabilities.expressionLibrary = library.map((entry: any) => ({
          ...entry,
          name: remap[entry.name] ?? entry.name,
        }))
        for (const step of expected.program?.steps ?? []) {
          if (step.action?.type === 'faceExpression' && remap[step.action.expression]) {
            step.action.expression = remap[step.action.expression]
          }
        }
      }
      let system: string, user: string, jsonSchema: Record<string, unknown>
      if (source.specialist === 'intent') {
        const selector = source.outputContract === 'autonomy-context' ? contextSelector : graphProperties['intent-orchestrator']
        system = options.promptDistill
          ? (source.outputContract === 'autonomy-context'
              ? PROMPT_DISTILLED_SPECIALIST_HEADERS['autonomy-context']
              : PROMPT_DISTILLED_SPECIALIST_HEADERS.intent)
          : selector.systemPrompt
        user = selector.userPromptTemplate.replace('{{userMessage}}', instruction).replace('{{suppliedContext}}', '{}')
        jsonSchema = source.outputContract === 'autonomy-context' ? AUTONOMY_CONTEXT_JSON_SCHEMA : ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA
      } else {
        const instructionInput = source.inputSource === 'autonomy'
          ? { plannerDecision: { ...inputs.plannerDecision, instruction, decidedAt: TIME } }
          : { userInstruction: instruction }
        const result = await builder.execute({ ...inputs, ...instructionInput, routingAnalysis: selectedRoutes }, {
          currentTime: TIME,
          environmentTaskEvidence: structuredClone(source.taskEvidence),
          ...(options.promptDistill ? { promptDistilledSpecialist: true } : {}),
        } as never, graphProperties['3'])
        system = result.messages[0].content
        user = result.messages[1].content
        jsonSchema = result.jsonSchema
      }
      const delegateVisual = visualTaskReference(source, expected)
      records.push({ system, user, jsonSchema,
        output: JSON.stringify(delegateVisual ? { delegatePlanning: true } : expected),
        ...(delegateVisual ? { plannerReferenceOutput: JSON.stringify(expected) } : {}), metadata: {
        recordId: `${source.id}--i${instructionIndex}--${variation}`, sourceCaseId: source.id, specialist: source.specialist,
        sourceSplit: source.split, developmentFold: source.fold, suite: source.suite, risk: source.risk,
        instructionIndex, contextVariation: variation, systemOwned: true,
        ...(source.contextRequirements ? { contextRequirements: structuredClone(source.contextRequirements) } : {}),
        ...(source.responseOptional ? { responseOptional: true } : {}),
        ...(source.inputSource ? { inputSource: source.inputSource } : {}),
        ...(source.outputContract ? { outputContract: source.outputContract } : {}),
      } })
      }
    }
  }
  return records
}
export function validateRecordOutput(record: ActionSelectorTrainingRecord): string[] {
  if (record.metadata.specialist === 'intent') {
    try { (record.metadata.outputContract === 'autonomy-context' ? parseAutonomyContext : parseEnvironmentIntentRouting)(record.output); return [] } catch (error) { return [String(error)] }
  }
  if (isPlanningDelegation(JSON.parse(record.output))) return []
  const envelope = JSON.parse(record.user)
  return validateEnvironmentSelectorOutput(record.output, envelope.currentEnvironment?.sessionId, envelope.activeExecutions ?? [], false).errors
}
export function validateDevelopmentRecords(records: ActionSelectorTrainingRecord[], selected = DEVELOPMENT_CASES, forbiddenCaseIds: string[] = []): string[] {
  const errors: string[] = []
  const byId = new Map(selected.map(item => [item.id, item]))
  const seen = new Set<string>()
  const counts = new Map<string, number>()
  for (const record of records) {
    const id = record.metadata.recordId
    if (seen.has(id)) errors.push(`${id}: duplicate record`)
    seen.add(id)
    const source = byId.get(record.metadata.sourceCaseId)
    if (!source || forbiddenCaseIds.includes(record.metadata.sourceCaseId)) { errors.push(`${id}: unknown or retired source`); continue }
    if (record.metadata.sourceSplit !== source.split || record.metadata.specialist !== source.specialist
      || record.metadata.systemOwned !== true || record.metadata.responseOptional !== source.responseOptional
      || record.metadata.inputSource !== source.inputSource || record.metadata.outputContract !== source.outputContract) errors.push(`${id}: provenance mismatch`)
    if (record.metadata.developmentFold !== source.fold) errors.push(`${id}: fold mismatch`)
    errors.push(...validateRecordOutput(record).map(error => `${id}: ${error}`))
    counts.set(source.id, (counts.get(source.id) ?? 0) + 1)
  }
  for (const source of selected) {
    const expected = source.instructions.reduce((sum, _, i) => sum + variationsForInstruction(source, i).length, 0)
    if (counts.get(source.id) !== expected) errors.push(`${source.id}: expected ${expected} records`)
    if (source.fold < 0 || source.fold >= DEVELOPMENT_FOLD_COUNT) errors.push(`${source.id}: invalid fold`)
  }
  return errors
}
export async function buildDevelopmentManifest(
  records: ActionSelectorTrainingRecord[],
  options: BuildRecordsOptions & {
    evaluation?: ActionSelectorTrainingRecord[]
    regression?: ActionSelectorTrainingRecord[]
  } = {},
) {
  const { lock, receipt } = await loadPriorEvaluationEvidence()
  const evaluation = options.evaluation ?? await buildDevelopmentRecords(EVALUATION_CASES, { promptDistill: options.promptDistill })
  const regression = options.regression ?? await buildDevelopmentRecords(REGRESSION_CASES, { promptDistill: options.promptDistill })
  return {
    version: 27, owner: 'environment-action-selector', sourceCaseCount: DEVELOPMENT_CASES.length,
    recordCount: records.length, foldCount: DEVELOPMENT_FOLD_COUNT,
    specialists: Object.fromEntries(['intent', 'task'].map(specialist => [specialist, {
      records: records.filter(item => item.metadata.specialist === specialist).length,
      regressionRecords: regression.filter(item => item.metadata.specialist === specialist).length,
      evaluationRecords: evaluation.filter(item => item.metadata.specialist === specialist).length,
    }])),
    datasetDigest: sha256(records), evaluationDigest: sha256(evaluation), regressionDigest: sha256(regression),
    developmentSourceDigest: sha256(DEVELOPMENT_CASES), graphPropertiesDigest: sha256({
      user: await loadGraphProperties(), autonomy: await loadGraphProperties('autonomy'),
    }),
    priorLockedDigest: lock.digest, priorLockedCaseCount: lock.caseIds.length,
    priorOneShotCompletedAt: receipt.completedAt, priorLockedCasesUsed: false, profileDataUsed: false,
  }
}
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const promptDistill = argv.includes('--prompt-distill')
  const { lock } = await loadPriorEvaluationEvidence()
  const records = await buildDevelopmentRecords(DEVELOPMENT_CASES, { promptDistill })
  const evaluation = await buildDevelopmentRecords(EVALUATION_CASES, { promptDistill })
  const regression = await buildDevelopmentRecords(REGRESSION_CASES, { promptDistill })
  const errors = [...validateDevelopmentRecords(regression, REGRESSION_CASES, lock.caseIds), ...validateDevelopmentRecords(records, DEVELOPMENT_CASES, lock.caseIds), ...validateDevelopmentRecords(evaluation, EVALUATION_CASES, lock.caseIds)]
  if (errors.length) throw new Error(errors.join('\n'))
  await mkdir(ACTION_SELECTOR_DIRECTORY, { recursive: true })
  await writeFile(DEVELOPMENT_RECORDS_PATH, `${records.map(record => JSON.stringify(record)).join('\n')}\n`)
  await writeFile(EVALUATION_RECORDS_PATH, `${evaluation.map(record => JSON.stringify(record)).join('\n')}\n`)
  await writeFile(REGRESSION_RECORDS_PATH, `${regression.map(record => JSON.stringify(record)).join('\n')}\n`)
  await writeFile(DEVELOPMENT_MANIFEST_PATH, `${JSON.stringify(await buildDevelopmentManifest(records, { promptDistill, evaluation, regression }), null, 2)}\n`)
  console.log(`Wrote ${records.length} development and ${evaluation.length} frozen evaluation records.`)
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(error => { console.error(error); process.exitCode = 1 })
