import fs from 'node:fs'
import path from 'node:path'
import { getAgentCatalogSnapshot } from '../../agents/agent-catalog.js'
import { agentTaskType } from '../../queue/agent-work-catalog.js'
import { openExecutionStore } from '../../durable-execution/storage.js'
import { autonomyActivityLimitSchema, autonomyActivityHistoryLimit, readRobotAutonomyActivity, type RobotAutonomyActivityRecord } from './autonomy-activity-history.node.js'
import { readActivationAssessmentsFromStore } from '../../active-operator/activation-history.js'
import { resolveActivationBaseline, type ActivationAssessment } from '../../active-operator/activation.js'
import {
  evaluateAutonomyGovernorGate,
  type AutonomyGovernorEvaluation,
  type SalienceGovernorRecommendation,
} from '../../active-operator/governor.js'
import { extractObservationSalienceEvidence } from '../../active-operator/salience-features.js'
import { evaluateLiveSalienceGovernor } from '../../active-operator/salience-live.js'
import { getDefaultSubconsciousCoreModel } from '../../subconscious-governor/neural-kernel.js'
import { loadConfig as loadActiveOperatorConfig } from '../../active-operator/state-persister.js'
import { loadCuriosityConfig } from '../../settings/config.js'
import { loadBufferForUser } from '../../buffers/conversation-buffer.js'
import { curiosityQuestionStore, evaluateQuestionAdmission } from '../../curiosity/curiosity-questions.js'
import { getLatestEnvironmentObservation } from '../../environment-interface/store.js'
import type { EnvironmentObservation } from '../../environment-interface/types.js'
import { systemPaths } from '../../storage/path-builder.js'
import { loadRobotOperatorConfig, readRobotOperatorBodyConnection, readRobotOperatorRuntimeState } from '../../robot/robot-operator.js'
import type { QueuedTask } from '../../queue/types.js'
import { getTriggerConfigService } from '../../queue/trigger-config-service.js'
import { getQueueManager } from '../../queue/unified-queue-manager.js'
import { collectSystemReviewIssues } from '../../help-tickets/code-review.js'
import { loadTrustLevel } from '../../tools/skills.js'
import { defineNode } from '../types.js'
import {
  DEFAULT_ROBOT_AUTONOMY_TASK_IDS,
  ROBOT_AUTONOMY_EXECUTOR_TASK_ID,
  ROBOT_AUTONOMY_LIFECYCLE_TASK_IDS,
  ROBOT_AUTONOMY_TASK_OPTIONS,
  type RobotAutonomyTaskDescriptor,
} from './autonomy-task-options.js'

type CachedCatalogGraphEntry = {
  source: string
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
} & ({ properties: Record<string, unknown> | undefined } | { error: Error })

const controllerCatalogGraphCache = new Map<string, CachedCatalogGraphEntry>()

function configuredTaskIds(value: unknown): string[] {
  const source = Array.isArray(value) ? value : DEFAULT_ROBOT_AUTONOMY_TASK_IDS
  return [...new Set(source
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(Boolean))]
}

async function isCuriosityAdmissibleForUser(username: string | undefined): Promise<boolean> {
  const normalized = typeof username === 'string' ? username.trim() : ''
  if (!normalized || normalized === 'anonymous') return true
  try {
    const config = loadCuriosityConfig(normalized)
    await curiosityQuestionStore.expireAgeStalePendingQuestions(normalized)
    const openQuestions = await curiosityQuestionStore.countPending(normalized)
    const trust = loadTrustLevel({ strict: false, username: normalized })
    return evaluateQuestionAdmission({
      maxOpenQuestions: config.maxOpenQuestions,
      openQuestions,
      currentTrust: trust,
      requiredTrust: config.minTrustLevel,
    }) === null
  } catch {
    return true
  }
}

async function resolveAvailableAutonomyTasks(
  taskIdsValue: unknown,
  options?: { username?: string; enforceRuntimeAdmission?: boolean },
): Promise<{
  tasks: RobotAutonomyTaskDescriptor[]
  unavailableTaskIds: string[]
}> {
  const selectedIds = configuredTaskIds(taskIdsValue)
  const catalog = getAgentCatalogSnapshot()
  const catalogById = new Map(catalog.agents.map(agent => [agent.id, agent]))
  const tasks: RobotAutonomyTaskDescriptor[] = []
  const unavailableTaskIds: string[] = []
  const checkAdmission = options?.enforceRuntimeAdmission === true && Boolean(options?.username?.trim())

  for (const id of selectedIds) {
    if (id === ROBOT_AUTONOMY_EXECUTOR_TASK_ID) {
      tasks.push({
        id,
        name: 'Robot Autonomy Executor',
        description: 'Execute embodied sensing, movement, conversation, and delegated computer tool use in Environment Mode.',
        kind: 'environment-executor',
        handler: 'environment.observation',
        taskType: 'environment_observation',
        priority: 'low',
        tags: ['robot', 'environment', 'embodied-action'],
      })
      continue
    }

    const agent = catalogById.get(id)
    if (!agent || agent.lifecycle === 'service' || !agent.canRun || ROBOT_AUTONOMY_LIFECYCLE_TASK_IDS.has(id)) {
      unavailableTaskIds.push(id)
      continue
    }
    if (checkAdmission && id === 'curiosity' && !(await isCuriosityAdmissibleForUser(options?.username))) {
      unavailableTaskIds.push(id)
      continue
    }
    tasks.push({
      id: agent.id,
      name: agent.displayName,
      description: agent.description,
      kind: 'agent',
      handler: agent.handler,
      taskType: agentTaskType(agent.id),
      priority: agent.priority,
      tags: agent.tags,
    })
  }

  return { tasks, unavailableTaskIds }
}

export function buildAutonomyOperations(
  tasks: RobotAutonomyTaskDescriptor[],
  previous: ActivationAssessment | null,
  activity: RobotAutonomyActivityRecord[],
  nowMs = Date.now(),
) {
  const sortedActivity = [...activity].sort((a, b) => {
    const ta = Date.parse(a.createdAt)
    const tb = Date.parse(b.createdAt)
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0)
  })
  const leadingCapabilityId = sortedActivity[0]?.capabilityId
  let leadingConsecutive = 0
  if (leadingCapabilityId) {
    for (const item of sortedActivity) {
      if (item.capabilityId !== leadingCapabilityId) break
      leadingConsecutive += 1
    }
  }
  return tasks.map(task => {
    const recorded = sortedActivity.filter(item => item.capabilityId === task.id)
    const latest = recorded[0] ?? null
    const latestMs = latest ? Date.parse(latest.createdAt) : NaN
    return {
      id: task.id,
      name: task.name,
      description: task.description,
      kind: task.kind,
      activation: previous?.levels[task.id]?.activation ?? 0,
      activationThreshold: 100,
      lastAssessment: previous?.levels[task.id] ?? null,
      activitySummary: {
        recentRuns: recorded.length,
        consecutiveSelections: task.id === leadingCapabilityId ? leadingConsecutive : 0,
        lastSelectedAt: latest?.createdAt ?? null,
        secondsSinceLastSelection: Number.isFinite(latestMs)
          ? Math.round(Math.max(0, (nowMs - latestMs) / 1000))
          : null,
        lastState: latest?.state ?? null,
      },
      recordedActivity: recorded,
    }
  })
}

function readControllerCatalogProperties(graphKey: string): Record<string, unknown> | undefined {
  const normalizedKey = graphKey.trim().toLowerCase()
  if (!normalizedKey) {
    throw new Error('[graph-streaming] Invalid workflow cognitive-graphs: A workflow name is required')
  }
  const baseName = `${normalizedKey}-mode.json`
  const customPath = path.join(systemPaths.etc, 'cognitive-graphs', 'custom', baseName)
  const defaultPath = path.join(systemPaths.etc, 'cognitive-graphs', baseName)
  const filePath = fs.existsSync(customPath)
    ? customPath
    : fs.existsSync(defaultPath)
      ? defaultPath
      : null
  if (!filePath) {
    throw new Error(`[graph-streaming] Invalid workflow ${customPath} or ${defaultPath}: Workflow not found: ${graphKey}`)
  }
  const stat = fs.statSync(filePath)
  const cached = controllerCatalogGraphCache.get(normalizedKey)
  if (
    cached
    && cached.source === filePath
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    if ('error' in cached) throw cached.error
    return cached.properties ? { ...cached.properties } : undefined
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { nodes?: Array<{ data?: { nodeType?: unknown; properties?: unknown } }> }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
      throw new Error(`Invalid workflow graph structure in ${filePath}`)
    }
    const catalogNode = parsed.nodes.find(node => node?.data?.nodeType === 'robot_autonomy_task_catalog')
    const rawProps = catalogNode?.data?.properties
    const properties = rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)
      ? { ...(rawProps as Record<string, unknown>) }
      : undefined
    controllerCatalogGraphCache.set(normalizedKey, {
      source: filePath,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      properties,
    })
    return properties ? { ...properties } : undefined
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    controllerCatalogGraphCache.set(normalizedKey, {
      source: filePath,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      error: failure,
    })
    throw failure
  }
}

export async function resolveControllerAdmissibleTaskIds(username?: string): Promise<string[]> {
  let configuredIds: unknown = DEFAULT_ROBOT_AUTONOMY_TASK_IDS
  try {
    const props = readControllerCatalogProperties(loadRobotOperatorConfig().robotAutonomyControllerGraph)
    if (props?.taskIds !== undefined) configuredIds = props.taskIds
  } catch {
    configuredIds = DEFAULT_ROBOT_AUTONOMY_TASK_IDS
  }
  const normalizedUser = typeof username === 'string' && username.trim() && username.trim() !== 'anonymous'
    ? username.trim()
    : undefined
  const { tasks } = await resolveAvailableAutonomyTasks(configuredIds, {
    username: normalizedUser,
    enforceRuntimeAdmission: Boolean(normalizedUser),
  })
  if (tasks.some(task => task.kind === 'agent') || fs.existsSync(systemPaths.agents)) {
    return tasks.map(task => task.id)
  }
  // Isolated temp-root test fixtures may copy `etc/agents.json` without `brain/agents/`
  const configuredAgents = getTriggerConfigService().load(false).config.agents
  const fallbackIds: string[] = []
  for (const id of configuredTaskIds(configuredIds)) {
    if (id === ROBOT_AUTONOMY_EXECUTOR_TASK_ID) {
      fallbackIds.push(id)
      continue
    }
    if (configuredAgents[id]?.enabled === false) continue
    if (normalizedUser && id === 'curiosity' && !(await isCuriosityAdmissibleForUser(normalizedUser))) continue
    fallbackIds.push(id)
  }
  return fallbackIds
}

export async function readActiveOperatorCatalogStatus(
  username: string,
  allWork: QueuedTask[],
  assessmentLimit = 12,
) {
  const properties = readControllerCatalogProperties(loadRobotOperatorConfig().robotAutonomyControllerGraph)
  const { tasks } = await resolveAvailableAutonomyTasks(properties?.taskIds)
  const taskIds = new Set(tasks.map(task => task.id))
  const work = allWork.filter(item => item.username === username
    && (taskIds.has(String(item.input?.agentId ?? '')) || taskIds.has(String(item.metadata?.selectedAgent ?? ''))))
  const activeOperatorConfig = loadActiveOperatorConfig()
  const store = openExecutionStore(username)
  try {
    const assessments = await readActivationAssessmentsFromStore(store, username, assessmentLimit)
    const previous = resolveActivationBaseline(
      assessments[0] ?? null,
      activeOperatorConfig.autonomyMode,
      activeOperatorConfig.modeUpdatedAt,
    )
    const activity = await readRobotAutonomyActivity(
      store,
      username,
      work,
      autonomyActivityHistoryLimit(properties?.limit),
      tasks.map(task => task.id),
    )
    const baseOperations = buildAutonomyOperations(tasks, previous, activity)
    const runtime = readRobotOperatorRuntimeState()
    const liveSalience = runtime?.salience
    const runtimeMs = runtime?.updatedAt ? Date.parse(runtime.updatedAt) : NaN
    const prevMs = previous?.assessedAt ? Date.parse(previous.assessedAt) : 0
    const modeMs = activeOperatorConfig.modeUpdatedAt ? Date.parse(activeOperatorConfig.modeUpdatedAt) : 0
    const useLiveSalienceLevels = (
      (activeOperatorConfig.autonomyMode === 'semi' || activeOperatorConfig.autonomyMode === 'full')
      && runtime?.mode === activeOperatorConfig.autonomyMode
      && Boolean(liveSalience)
      && (!activeOperatorConfig.modeUpdatedAt || liveSalience?.modeUpdatedAt === activeOperatorConfig.modeUpdatedAt)
      && Number.isFinite(runtimeMs)
      && runtimeMs >= Math.max(prevMs, Number.isFinite(modeMs) ? modeMs : 0)
    )
    const operations = useLiveSalienceLevels && liveSalience
      ? baseOperations.map(op => ({
          ...op,
          activation: typeof liveSalience.levels[op.id] === 'number'
            ? liveSalience.levels[op.id]!
            : op.activation,
          ...(!op.lastAssessment && liveSalience.reason
            ? {
                lastAssessment: {
                  operationId: op.id,
                  activation: liveSalience.levels[op.id] ?? 0,
                  reason: liveSalience.gatedOperations[op.id]
                    ? `Gated (${liveSalience.gatedOperations[op.id]})`
                    : liveSalience.reason,
                  instruction: '',
                  assessedAt: runtime!.updatedAt,
                  mode: activeOperatorConfig.autonomyMode,
                },
              }
            : {}),
        }))
      : baseOperations
    return {
      operations,
      assessments,
      ...(useLiveSalienceLevels && liveSalience ? { salience: liveSalience } : {}),
    }
  } finally {
    store.close()
  }
}

export function measureSecondsSinceHumanInteraction(
  username: string | undefined,
  observation: EnvironmentObservation | undefined,
  nowMs = Date.now(),
): number | null {
  const normalizedUsername = typeof username === 'string' ? username.trim() : ''
  if (normalizedUsername) {
    const messages = loadBufferForUser(normalizedUsername, 'conversation').messages
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index]
      if (entry?.role !== 'user') continue
      const rawTs = entry.timestamp as unknown
      const parsedMs = typeof rawTs === 'number' && Number.isFinite(rawTs)
        ? rawTs
        : typeof rawTs === 'string' && rawTs.trim()
          ? (Number.isFinite(Number(rawTs)) ? Number(rawTs) : Date.parse(rawTs))
          : NaN
      if (Number.isFinite(parsedMs) && parsedMs > 0) {
        return Math.max(0, (nowMs - parsedMs) / 1000)
      }
    }
  }
  const bodyHumanSec = observation?.state?.spatialCuriosity?.secondsSinceHumanActivity
  if (typeof bodyHumanSec === 'number' && Number.isFinite(bodyHumanSec) && bodyHumanSec >= 0) {
    return bodyHumanSec
  }
  return null
}

export const robotAutonomyTaskCatalogNode = defineNode({
  id: 'robot_autonomy_task_catalog',
  name: 'Available Autonomy Tasks',
  category: 'operator',
  inputs: [
    { name: 'robotObserver', type: 'object', optional: true, description: 'Validated Robot Operator cycle metadata for downstream embodied execution' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Current active desires forwarded into the embodied autonomy loop context' },
  ],
  outputs: [
    { name: 'activationState', type: 'object' },
    { name: 'memoryHints', type: 'object', description: 'Memory selection recorded by the previous assessment.' },
    { name: 'tasks', type: 'array', description: 'Configured tasks that are currently executable, with their Agent Catalog descriptions' },
    { name: 'taskIds', type: 'array', description: 'Identifiers of the currently available tasks' },
    { name: 'unavailableTaskIds', type: 'array', description: 'Configured tasks that are missing, disabled, or not executable' },
    { name: 'count', type: 'number', description: 'Number of tasks currently available to the controller' },
    { name: 'loopContext', type: 'object', description: 'Explicit autonomy trigger context handed to workflow_call(environment-mode)' },
  ],
  properties: {
    taskIds: [...DEFAULT_ROBOT_AUTONOMY_TASK_IDS],
    limit: 10,
    includeActivityHistory: true,
  },
  propertySchemas: {
    limit: autonomyActivityLimitSchema,
    includeActivityHistory: { type: 'boolean', label: 'Include Activity History', default: true, description: 'Whether recorded autonomous activity was selected.' },
    taskIds: {
      type: 'multiselect',
      default: [...DEFAULT_ROBOT_AUTONOMY_TASK_IDS],
      label: 'Available Tasks',
      description: 'Operations the Active Operator may select in Semi or Full mode. Names, descriptions, handlers, and current availability come from the canonical Agent Catalog.',
      options: ROBOT_AUTONOMY_TASK_OPTIONS,
    },
  },
  description: 'Loads the configured Active Operator operations from the canonical Agent Catalog. It advertises capabilities to the LLM but does not choose or start a task.',
  async execute(inputs, context, properties) {
    const { tasks: catalogTasks, unavailableTaskIds } = await resolveAvailableAutonomyTasks(properties?.taskIds, {
      username: context.username,
      enforceRuntimeAdmission: true,
    })
    const activeOperatorConfig = loadActiveOperatorConfig()
    const mode = activeOperatorConfig.autonomyMode
    const bodyConnection = readRobotOperatorBodyConnection(context.robotOperatorContext?.sessionId)
    const observation = getLatestEnvironmentObservation(bodyConnection.sessionId ?? undefined)
    const secondsSinceHumanInteraction = measureSecondsSinceHumanInteraction(context.username, observation)
    const rawStationary = observation?.state?.spatialCuriosity?.secondsStationary
    const secondsStationary = typeof rawStationary === 'number' && Number.isFinite(rawStationary) && rawStationary >= 0
      ? rawStationary
      : null
    let previous: ActivationAssessment | null = null
    let activity: Awaited<ReturnType<typeof readRobotAutonomyActivity>> = []
    let governor: AutonomyGovernorEvaluation | undefined
    let salienceEvidence: unknown
    let semiAccumulation: unknown
    let tasks = catalogTasks
    if (context.username) {
      const store = openExecutionStore(context.username)
      try {
        const latestAssessment = (await readActivationAssessmentsFromStore(store, context.username, 1))[0] ?? null
        previous = resolveActivationBaseline(latestAssessment, mode, activeOperatorConfig.modeUpdatedAt)
        const manager = getQueueManager()
        const allQueueTasks = manager.getAllTasks()
        if (properties?.includeActivityHistory !== false) {
          const taskIdSet = new Set(catalogTasks.map(task => task.id))
          const work = [...allQueueTasks, ...manager.getHistory()].filter(item => item.username === context.username
            && (taskIdSet.has(String(item.input?.agentId ?? '')) || taskIdSet.has(String(item.metadata?.selectedAgent ?? ''))))
          activity = await readRobotAutonomyActivity(store, context.username, work,
            autonomyActivityHistoryLimit(properties?.limit), catalogTasks.map(task => task.id))
        }
        const suppliedProposal = (
          context.robotOperatorContext
          && typeof context.robotOperatorContext === 'object'
          && (context.robotOperatorContext as Record<string, unknown>).salienceProposal
          && typeof (context.robotOperatorContext as Record<string, unknown>).salienceProposal === 'object'
        )
          ? ((context.robotOperatorContext as Record<string, unknown>).salienceProposal as Record<string, unknown>)
          : null
        const suppliedSemiTrigger = (
          context.robotOperatorContext
          && typeof context.robotOperatorContext === 'object'
          && (context.robotOperatorContext as Record<string, unknown>).semiTrigger
        )
          ? (context.robotOperatorContext as Record<string, unknown>).semiTrigger
          : undefined

        if (suppliedProposal || getDefaultSubconsciousCoreModel() === null) {
          governor = evaluateAutonomyGovernorGate({
            username: context.username,
            candidateTaskIds: catalogTasks.map(task => task.id),
            observation,
            activity,
            queueItems: allQueueTasks,
            store,
          })
          if (suppliedProposal && typeof suppliedProposal.action === 'string') {
            governor.salience = suppliedProposal as unknown as SalienceGovernorRecommendation
          }
          salienceEvidence = extractObservationSalienceEvidence(observation, bodyConnection.connected)
          semiAccumulation = suppliedSemiTrigger
        } else {
          const liveGov = await evaluateLiveSalienceGovernor({
            username: context.username,
            mode,
            semiAssessmentMinutes: activeOperatorConfig.semiAssessmentMinutes,
            modeUpdatedAt: activeOperatorConfig.modeUpdatedAt,
            candidateTaskIds: catalogTasks.map(task => task.id),
            sessionId: bodyConnection.sessionId ?? undefined,
            bodyConnected: bodyConnection.connected,
            observation,
            activity,
            queueItems: allQueueTasks,
            store,
            dryRun: true,
          })
          governor = liveGov.gate
          salienceEvidence = liveGov.evidenceSummary
          semiAccumulation = liveGov.semiAccumulation
        }
        const admittedSet = new Set(governor.admittedTaskIds)
        tasks = catalogTasks.filter(task => admittedSet.has(task.id))
        for (const task of catalogTasks) {
          if (!admittedSet.has(task.id) && !unavailableTaskIds.includes(task.id)) {
            unavailableTaskIds.push(task.id)
          }
        }
      } finally { store.close() }
    }
    const activationState = {
      mode, assessedAt: new Date().toISOString(), previous,
      bodyConnection,
      inactivity: {
        secondsSinceHumanInteraction,
        secondsStationary,
      },
      ...(governor ? { governor } : {}),
      ...(salienceEvidence ? { salienceEvidence } : {}),
      ...(semiAccumulation ? { semiAccumulation } : {}),
      localTime: new Date().toString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      systemIssues: context.username && tasks.some(task => task.id === 'system-code-review')
        ? collectSystemReviewIssues(context.username, { persist: Boolean(context.graphExecution) }) : [],
      operations: buildAutonomyOperations(tasks, previous, activity),
    }
    const activeDesires = Array.isArray(inputs?.activeDesires) ? inputs.activeDesires : []
    const loopContext = {
      origin: 'autonomy',
      autonomy: true,
      autonomyMode: mode,
      autonomyTasks: tasks,
      activationState,
      activeDesires,
      ...(inputs?.robotObserver ? { robotObserver: inputs.robotObserver } : {}),
      ...(bodyConnection.sessionId ? { sessionId: bodyConnection.sessionId } : {}),
    }
    return {
      activationState,
      memoryHints: mode === 'full' && previous?.memoryRequest ? { needsMemory: true, ...previous.memoryRequest } : { needsMemory: false },
      tasks,
      taskIds: tasks.map(task => task.id),
      unavailableTaskIds,
      count: tasks.length,
      loopContext,
    }
  },
})
