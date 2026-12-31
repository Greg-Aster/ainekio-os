import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { systemPaths } from '../storage/path-builder.js'
import type { EnvironmentObservation } from '../environment-interface/types.js'
import { summarizeEnvironmentBridgeState } from '../environment-interface/store.js'
import type { AutonomyMode, QueuedTask } from '../queue/types.js'
import { canonicalJSON } from '../durable-execution/store.js'
import { openExecutionStore } from '../durable-execution/storage.js'

const SERVICES_CONFIG_PATH = path.join(systemPaths.etc, 'services.json')
const AGENTS_CONFIG_PATH = path.join(systemPaths.etc, 'agents.json')
export const ROBOT_OPERATOR_RUNTIME_FILE = path.join(systemPaths.logs, 'run', 'robot-operator-state.json')

export type RobotObserverTriggerSource = 'user' | 'autonomy'
export type RobotOperatorStimulusAgent = 'robot-autonomy-controller'
export type RobotOperatorCycleRequester =
  | RobotOperatorStimulusAgent
  | 'environment-perception'

const ROBOT_AUTONOMY_HANDLERS = new Set([
  'workflow.robot-autonomy-controller',
])

export function isAutonomousExecution(
  store: ReturnType<typeof openExecutionStore>,
  executionId: string,
): boolean {
  const record = store.get(executionId)
  if (
    record.definition.graphId === 'robot-autonomy-controller'
    || record.definition.graphId === 'Active Operator'
  ) {
    return true
  }
  const task = store.task(executionId)
  if (task?.source === 'autonomy') return true
  const entry = store.entryOrNull(executionId) as Record<string, any> | null
  const ctx = entry?.context && typeof entry.context === 'object'
    ? entry.context as Record<string, any>
    : null
  if (!ctx) return false
  if (ctx.cognitiveMode === 'robot-autonomy-controller') return true
  if (ctx.origin === 'autonomy' || ctx.inputSource === 'autonomy' || ctx.autonomy === true) return true
  if (ctx.sourceAgent === 'robot-autonomy-controller' || ctx.triggeredBy === 'robot-autonomy-controller') return true
  if (
    ctx.triggeredBy === 'agent-follow-on'
    || (typeof ctx.idempotencyKey === 'string' && ctx.idempotencyKey.startsWith('agent-follow-on:'))
  ) {
    return true
  }
  if (ctx.subconsciousSituation && typeof ctx.subconsciousSituation === 'object') return true
  const robotCtx = ctx.robotOperatorContext && typeof ctx.robotOperatorContext === 'object'
    ? ctx.robotOperatorContext as Record<string, any>
    : null
  if (robotCtx?.stimulusAgent === 'robot-autonomy-controller') return true
  const observer = robotCtx?.robotObserver && typeof robotCtx.robotObserver === 'object'
    ? robotCtx.robotObserver as Record<string, any>
    : null
  return observer?.requestedBy === 'robot-autonomy-controller'
    || observer?.triggerSource === 'autonomy'
}

export interface RobotObserverCycleMetadata {
  cycleId: string
  step: number
  triggerSource: RobotObserverTriggerSource
  graph: string
  requestedBy: RobotOperatorCycleRequester
}

/** Shared admission facts for a new Controller run or an existing execution's wake-up. */
export function robotAutonomyControllerContext(cycleId: string, graph: string, sessionId?: string) {
  const robotObserver: RobotObserverCycleMetadata = {
    cycleId, step: 1, triggerSource: 'autonomy', graph, requestedBy: 'robot-autonomy-controller',
  }
  return { robotObserver, stimulusAgent: 'robot-autonomy-controller', currentVisualEvidence: false,
    ...(sessionId ? { sessionId } : {}) }
}

export interface RobotOperatorConfig {
  enabled: boolean
  robotAutonomyControllerGraph: string
  environmentGraph: string
  sessionId?: string
}

export interface RobotOperatorChildRuntimeState {
  id: RobotOperatorStimulusAgent
  enabled: boolean
  handler: string
  graph: string
  lastAdmittedAt?: string
  lastTaskId?: string
  lastOutcome?: string
}

export interface LiveSalienceRuntimeSnapshot {
  policyId: string
  action: 'continue' | 'stay_available' | 'propose_switch'
  continueScore: number
  stayAvailableScore: number
  selectedOperationId: string | null
  reason: string
  levels: Record<string, number>
  gatedOperations: Record<string, string>
  modeUpdatedAt?: string
}

export interface RobotOperatorRuntimeState {
  version: 1
  serviceId: 'robot-operator'
  updatedAt: string
  mode: AutonomyMode
  lifecycle: 'starting' | 'armed' | 'dormant' | 'admitting' | 'failed' | 'stopped'
  reason: string
  children: Record<RobotOperatorStimulusAgent, RobotOperatorChildRuntimeState>
  salience?: LiveSalienceRuntimeSnapshot
}

const DEFAULT_CONFIG: RobotOperatorConfig = {
  enabled: true,
  robotAutonomyControllerGraph: 'robot-autonomy-controller',
  environmentGraph: 'environment',
}

function configuredGraph(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value.trim())
    ? value.trim()
    : fallback
}

function serviceConfig(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(SERVICES_CONFIG_PATH, 'utf8')) as {
      services?: Record<string, Record<string, unknown>>
    }
    return parsed.services?.['robot-operator'] ?? {}
  } catch {
    return {}
  }
}

export function loadRobotOperatorConfig(): RobotOperatorConfig {
  const configured = serviceConfig()
  const environmentGraph = configuredGraph(configured.environmentGraph, DEFAULT_CONFIG.environmentGraph)
  const sessionId = typeof configured.sessionId === 'string' && configured.sessionId.trim()
    ? configured.sessionId.trim()
    : undefined
  return {
    enabled: typeof configured.enabled === 'boolean' ? configured.enabled : DEFAULT_CONFIG.enabled,
    robotAutonomyControllerGraph: configuredGraph(
      configured.robotAutonomyControllerGraph,
      DEFAULT_CONFIG.robotAutonomyControllerGraph,
    ),
    environmentGraph,
    sessionId,
  }
}

function isConfiguredAgentEnabled(id: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(AGENTS_CONFIG_PATH, 'utf8')) as {
      agents?: Record<string, { enabled?: unknown }>
    }
    return parsed.agents?.[id]?.enabled === true
  } catch {
    return false
  }
}

function selectedRobotSession(sessionId?: string) {
  const bridge = summarizeEnvironmentBridgeState()
  const selectedId = sessionId || loadRobotOperatorConfig().sessionId
  const session = selectedId ? bridge.sessions.find(item => item.sessionId === selectedId)
    : [...bridge.sessions].sort((a, b) => Number(b.status === 'connected') - Number(a.status === 'connected')
      || b.lastSeenAt.localeCompare(a.lastSeenAt))[0]
  return { bridge, session, selectedId }
}

/** Current selected-body connection facts, shared by autonomy admission and result consumers. */
export function readRobotOperatorBodyConnection(sessionId?: string) {
  const { bridge, session, selectedId } = selectedRobotSession(sessionId)
  const state = session?.latestObservation?.state
  const body = state?.body as { authenticated?: boolean; robotId?: string } | undefined
  const gateway = state?.gateway as { robots?: Record<string, { connection_state?: string }> } | undefined
  const robot = body?.robotId ? gateway?.robots?.[body.robotId] : undefined
  const muted = !bridge.enabled
  const connected = bridge.enabled && session?.status === 'connected'
    && state?.adapterConnected !== false && body?.authenticated === true
    && (robot?.connection_state === undefined || robot.connection_state === 'online')
  return {
    sessionId: session?.sessionId ?? selectedId ?? null,
    robotId: body?.robotId ?? null,
    connected,
    muted,
    reason: muted
      ? 'Paused by Body Control'
      : (connected ? null : 'Selected robot body is disconnected or unavailable'),
  }
}

export function isRobotOperatorChildEnabled(agent: RobotOperatorStimulusAgent): boolean {
  return isConfiguredAgentEnabled(agent)
}

export function robotOperatorChildGraph(
  config: RobotOperatorConfig,
  _agent: RobotOperatorStimulusAgent,
): string {
  return config.robotAutonomyControllerGraph
}

/** Live graph executions, not a reconstruction from the Robot Status display. */
export function activeRobotExecutions(username: string) {
  const store = openExecutionStore(username)
  try {
    return store.withDocumentReadScope(() => store.active(username).flatMap(record => {
      if (store.entryOrNull(record.executionId, ['context', 'cognitiveMode']) !== 'environment') return []
      return [{ executionId: record.executionId, status: record.status,
        sessionId: store.entryOrNull(record.executionId, ['context', 'robotOperatorContext', 'sessionId'])
          ?? store.entryOrNull(record.executionId, ['context', 'sessionId']),
        stimulusAgent: store.entryOrNull(record.executionId, ['context', 'robotOperatorContext', 'stimulusAgent']),
        waitingReason: record.waitingReason, checkpointVersion: record.checkpointVersion,
        resumePending: store.dispatches(record.executionId).some(effect => effect.kind === 'graph_resume'
          && ['pending', 'admitted', 'accepted'].includes(effect.status)) }]
    }))
  } finally { store.close() }
}

function hasRobotObserverMetadata(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, any>
  return Boolean(
    record.metadata?.robotObserver
    || record.observation?.metadata?.robotObserver
    || record.actionContext?.robotObserver
    || record.robotOperatorContext?.robotObserver,
  )
}

export function isRobotAutonomyWorkItem(
  task: Pick<QueuedTask, 'handler' | 'input'>,
): boolean {
  return ROBOT_AUTONOMY_HANDLERS.has(task.handler)
    || hasRobotObserverMetadata(task.input)
}

function parseRobotOperatorRuntimeRecord(parsed: Record<string, any>): RobotOperatorRuntimeState | null {
  if (parsed?.version !== 1 || parsed.serviceId !== 'robot-operator') return null
  if (!['reactive', 'semi', 'full'].includes(parsed.mode)) return null
  if (!['starting', 'armed', 'dormant', 'admitting', 'failed', 'stopped'].includes(parsed.lifecycle)) return null
  const childIds: RobotOperatorStimulusAgent[] = [
    'robot-autonomy-controller',
  ]
  const optionalText = (value: unknown, maxLength: number): string | undefined => (
    typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : undefined
  )
  const children = {} as Record<RobotOperatorStimulusAgent, RobotOperatorChildRuntimeState>
  for (const id of childIds) {
    const child = parsed.children?.[id]
    if (!child || typeof child !== 'object' || Array.isArray(child)) return null
    const lastAdmittedAt = optionalText(child.lastAdmittedAt, 50)
    const lastTaskId = optionalText(child.lastTaskId, 200)
    const lastOutcome = optionalText(child.lastOutcome, 500)
    children[id] = {
      id,
      enabled: child.enabled === true,
      handler: optionalText(child.handler, 100) ?? `workflow.${id}`,
      graph: configuredGraph(child.graph, robotOperatorChildGraph(DEFAULT_CONFIG, id)),
      ...(lastAdmittedAt ? { lastAdmittedAt } : {}),
      ...(lastTaskId ? { lastTaskId } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
    }
  }
  let salience: LiveSalienceRuntimeSnapshot | undefined
  if (parsed.salience && typeof parsed.salience === 'object' && !Array.isArray(parsed.salience)) {
    const rawSal = parsed.salience as Record<string, unknown>
    const action = rawSal.action
    if (
      typeof rawSal.policyId === 'string'
      && (action === 'continue' || action === 'stay_available' || action === 'propose_switch')
    ) {
      const levels: Record<string, number> = {}
      if (rawSal.levels && typeof rawSal.levels === 'object' && !Array.isArray(rawSal.levels)) {
        for (const [k, v] of Object.entries(rawSal.levels as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            levels[k.slice(0, 80)] = Math.max(0, Math.min(100, Math.round(v)))
          }
        }
      }
      const gatedOperations: Record<string, string> = {}
      if (rawSal.gatedOperations && typeof rawSal.gatedOperations === 'object' && !Array.isArray(rawSal.gatedOperations)) {
        for (const [k, v] of Object.entries(rawSal.gatedOperations as Record<string, unknown>)) {
          if (typeof v === 'string' && v.trim()) {
            gatedOperations[k.slice(0, 80)] = v.trim().slice(0, 120)
          }
        }
      }
      const modeUpdatedAt = optionalText(rawSal.modeUpdatedAt, 50)
      salience = {
        policyId: rawSal.policyId.slice(0, 80),
        action,
        continueScore: typeof rawSal.continueScore === 'number' && Number.isFinite(rawSal.continueScore)
          ? Math.max(0, Math.min(100, Math.round(rawSal.continueScore * 10) / 10))
          : 0,
        stayAvailableScore: typeof rawSal.stayAvailableScore === 'number' && Number.isFinite(rawSal.stayAvailableScore)
          ? Math.max(0, Math.min(100, Math.round(rawSal.stayAvailableScore * 10) / 10))
          : 0,
        selectedOperationId: typeof rawSal.selectedOperationId === 'string' && rawSal.selectedOperationId.trim()
          ? rawSal.selectedOperationId.trim().slice(0, 80)
          : null,
        reason: typeof rawSal.reason === 'string' ? rawSal.reason.slice(0, 300) : '',
        levels,
        gatedOperations,
        ...(modeUpdatedAt ? { modeUpdatedAt } : {}),
      }
    }
  }
  return {
    version: 1,
    serviceId: 'robot-operator',
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt.slice(0, 50) : '',
    mode: parsed.mode,
    lifecycle: parsed.lifecycle,
    reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '',
    children,
    ...(salience ? { salience } : {}),
  }
}

function runtimeSemanticSignature(
  state: Pick<RobotOperatorRuntimeState, 'mode' | 'lifecycle' | 'reason' | 'children' | 'salience'>,
): string {
  return canonicalJSON({
    mode: state.mode,
    lifecycle: state.lifecycle,
    reason: state.reason,
    children: state.children,
    ...(state.salience ? { salience: state.salience } : {}),
  })
}

export function readRobotOperatorRuntimeState(): RobotOperatorRuntimeState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(ROBOT_OPERATOR_RUNTIME_FILE, 'utf8')) as Record<string, any>
    return parseRobotOperatorRuntimeRecord(parsed)
  } catch {
    return null
  }
}

export function writeRobotOperatorRuntimeState(
  state: Omit<RobotOperatorRuntimeState, 'version' | 'serviceId' | 'updatedAt'>,
): RobotOperatorRuntimeState {
  const rawNext: RobotOperatorRuntimeState = {
    version: 1,
    serviceId: 'robot-operator',
    updatedAt: new Date().toISOString(),
    ...state,
  }
  const next = parseRobotOperatorRuntimeRecord(rawNext) ?? rawNext
  const existing = readRobotOperatorRuntimeState()
  if (existing && runtimeSemanticSignature(existing) === runtimeSemanticSignature(next)) {
    return existing
  }
  const runtimeDir = path.dirname(ROBOT_OPERATOR_RUNTIME_FILE)
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  const temporary = `${ROBOT_OPERATOR_RUNTIME_FILE}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    try { fs.chmodSync(temporary, 0o600) } catch {}
    fs.renameSync(temporary, ROBOT_OPERATOR_RUNTIME_FILE)
  } finally {
    try { fs.rmSync(temporary, { force: true }) } catch {}
  }
  return next
}

export function robotObserverSourceAllowed(
  mode: AutonomyMode,
  source: RobotObserverTriggerSource,
): boolean {
  return source === 'user' || mode === 'semi' || mode === 'full'
}

export function readRobotObserverCycle(
  observation: Pick<EnvironmentObservation, 'metadata'> | null | undefined,
): RobotObserverCycleMetadata | null {
  return parseRobotObserverCycle(observation?.metadata?.robotObserver)
}

export function parseRobotObserverCycle(value: unknown): RobotObserverCycleMetadata | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const cycleId = typeof record.cycleId === 'string' ? record.cycleId.trim() : ''
  const step = typeof record.step === 'number' ? Math.floor(record.step) : 0
  const triggerSource = record.triggerSource
  const requestedBy = record.requestedBy
  const graph = typeof record.graph === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(record.graph)
    ? record.graph
    : 'environment'
  if (
    !cycleId
    || step < 1
    || (triggerSource !== 'user' && triggerSource !== 'autonomy')
    || (
      requestedBy !== 'robot-autonomy-controller'
      && requestedBy !== 'environment-perception'
    )
  ) return null
  return {
    cycleId,
    step,
    triggerSource,
    graph,
    requestedBy,
  }
}

export function beginEnvironmentPerceptionCycle(
  cycleId: string,
  graph: string,
): RobotObserverCycleMetadata | null {
  const normalizedCycleId = cycleId.trim()
  const normalizedGraph = /^[a-zA-Z0-9_-]{1,80}$/.test(graph) ? graph : 'environment'
  if (!normalizedCycleId) return null
  return {
    cycleId: normalizedCycleId,
    step: 1,
    triggerSource: 'user',
    graph: normalizedGraph,
    requestedBy: 'environment-perception',
  }
}

export function nextRobotObserverCycle(
  current: RobotObserverCycleMetadata,
): RobotObserverCycleMetadata {
  return { ...current, step: current.step + 1 }
}
