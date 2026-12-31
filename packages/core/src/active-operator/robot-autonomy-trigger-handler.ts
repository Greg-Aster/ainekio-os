import { randomUUID } from 'node:crypto'
import { audit } from '../system/audit.js'
import { getOperatorMode } from './mode-controller.js'
import { canWriteMemory } from '../graph/cognitive-mode.js'
import { withUserContext } from '../storage/context.js'
import {
  isRobotOperatorChildEnabled,
  loadRobotOperatorConfig,
  robotAutonomyControllerContext,
  robotObserverSourceAllowed,
  robotOperatorChildGraph,
  type RobotOperatorStimulusAgent,
} from '../robot/robot-operator.js'
import type { QueuedTask } from '../queue/types.js'
import type { WorkHandlerContext } from '../queue/execution-engine.js'
import { ExecutionConflictError } from '../durable-execution/types.js'
import { getUserByUsername } from '../auth/users.js'

function requestedSessionId(task: QueuedTask, configuredSessionId?: string): string | undefined {
  if (typeof task.input.sessionId === 'string' && task.input.sessionId.trim()) return task.input.sessionId.trim()
  const args = Array.isArray(task.input.args) ? task.input.args : []
  const sessionArg = args.find((value: unknown) => typeof value === 'string' && value.startsWith('--session='))
  const parsed = typeof sessionArg === 'string' ? sessionArg.slice('--session='.length).trim() : ''
  return parsed || configuredSessionId
}

function stimulusAgent(task: QueuedTask): RobotOperatorStimulusAgent {
  if (
    task.handler === 'workflow.robot-autonomy-controller'
    || task.input.agentId === 'robot-autonomy-controller'
  ) {
    return 'robot-autonomy-controller'
  }
  throw new Error(`Unsupported robot autonomy workflow: ${task.handler || String(task.input.agentId ?? 'unknown')}`)
}

async function executeRobotAutonomyControllerGraph(
  task: QueuedTask,
  graphName: string,
  environmentGraph: string,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const [{ GraphConfigurationError, loadGraphForMode }, { collectNodeOutputs, listFailedNodes, runGraph }] = await Promise.all([
    import('../graph/graph-streaming.js'),
    import('../graph/graph-runtime.js'),
  ])
  const user = getUserByUsername(task.username)
  if (!user) throw new Error(`Robot Autonomy Controller user not found: ${task.username}`)
  const loaded = await loadGraphForMode(graphName, user.username)
  const cycleId = typeof task.input.cycleId === 'string' && task.input.cycleId.trim()
    ? task.input.cycleId.trim()
    : task.correlationId?.trim()
      ? task.correlationId.trim()
      : randomUUID()
  const baseOperatorContext = robotAutonomyControllerContext(cycleId, graphName, sessionId)
  const salienceProposal = (
    task.metadata?.salienceProposal && typeof task.metadata.salienceProposal === 'object'
      ? task.metadata.salienceProposal
      : task.input?.salienceProposal && typeof task.input.salienceProposal === 'object'
        ? task.input.salienceProposal
        : undefined
  )
  const semiTrigger = (
    task.input?.semiTrigger && typeof task.input.semiTrigger === 'object'
      ? task.input.semiTrigger
      : undefined
  )
  const operatorContext = {
    ...baseOperatorContext,
    ...(salienceProposal ? { salienceProposal } : {}),
    ...(semiTrigger ? { semiTrigger } : {}),
  }
  const robotObserver = baseOperatorContext.robotObserver
  const graphState = await withUserContext(
    { userId: user.id, username: user.username, role: user.role },
    () => runGraph({
      graph: loaded.graph,
      signal,
      context: {
        userId: user.id,
        username: user.username,
        cognitiveMode: 'environment',
        mode: 'system',
        dialogueType: 'system',
        allowMemoryWrites: canWriteMemory('environment'),
        environment: 'server',
        robotOperatorContext: operatorContext,
        robotOperatorEnvironmentGraph: environmentGraph,
        abortSignal: signal,
      },
    }),
  )
  const failures = listFailedNodes(graphState)
  if (graphState.status === 'failed' || graphState.error || failures.length > 0) {
    if (graphState.error instanceof ExecutionConflictError || graphState.error instanceof GraphConfigurationError) {
      throw graphState.error
    }
    throw new Error(`Robot Autonomy Controller graph failed: ${graphState.error?.message || failures[0]?.error || graphState.status}`, { cause: graphState.error })
  }
  // A durable graph can yield before the controller has made a decision.
  // Its existing execution owns continuation after the requested work returns.
  if (graphState.status === 'waiting') {
    return {
      graphExecuted: true,
      executionId: graphState.executionId,
      executionStatus: graphState.status,
      graph: graphName,
      agentId: 'robot-autonomy-controller',
      cycle: robotObserver,
    }
  }
  const outputs = collectNodeOutputs(graphState)
  const embodiedRun = Object.values(outputs).find(output => output && 'childResult' in output) as
    | { childResult?: Record<string, unknown>; nodeOutputs?: Record<string, any>; completed?: boolean }
    | undefined
  return {
    graphExecuted: true,
    executionId: graphState.executionId,
    executionStatus: graphState.status,
    graph: graphName,
    agentId: 'robot-autonomy-controller',
    cycle: robotObserver,
    ...(embodiedRun ? { childResult: embodiedRun.childResult, completed: embodiedRun.completed } : {}),
  }
}

export async function executeRobotAutonomyTriggerWork(
  task: QueuedTask,
  context: WorkHandlerContext,
): Promise<Record<string, unknown>> {
  const agentId = stimulusAgent(task)
  const manual = task.source === 'user'
  const mode = getOperatorMode()
  if (!robotObserverSourceAllowed(mode, manual ? 'user' : 'autonomy')) {
    return { skipped: true, reason: 'active_operator_reactive', mode, agentId }
  }
  if (!isRobotOperatorChildEnabled(agentId)) {
    return { skipped: true, reason: `${agentId.replace(/-/g, '_')}_disabled`, agentId }
  }

  const config = loadRobotOperatorConfig()
  const requestedSession = requestedSessionId(task, config.sessionId)
  const graphName = robotOperatorChildGraph(config, agentId)
  const result = await executeRobotAutonomyControllerGraph(
    task,
    graphName,
    config.environmentGraph,
    requestedSession,
    context.signal,
  )
  audit({
    level: 'info',
    category: 'action',
    event: 'robot_autonomy_controller_completed',
    actor: agentId,
    details: { taskId: task.id, mode, graph: graphName },
  })
  return result
}
