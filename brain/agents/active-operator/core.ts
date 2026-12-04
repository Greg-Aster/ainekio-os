import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  activeRobotExecutions, acquireLock, getOperatorMode, getCurrentlyActiveUser,
  initGlobalLogger, isRobotOperatorChildEnabled, isSleepRuntimeActive,
  readActiveQueueItems, loadRobotOperatorConfig, onAuthenticatedSessionChange, robotOperatorChildGraph,
  loadGraphForMode, SLEEP_RUNTIME_FILE, systemPaths, writeRobotOperatorRuntimeState,
  loadActiveOperatorConfig, updateActiveOperatorConfig, readRobotOperatorBodyConnection,
  getDefaultSalienceGruModel, getDefaultSubconsciousCoreModel, summarizeEnvironmentBridgeState,
  evaluateLiveSalienceGovernor, resetLiveSalienceGovernorState,
  type LiveSalienceRuntimeSnapshot, type RobotOperatorChildRuntimeState, type RobotOperatorStimulusAgent,
} from '@metahuman/core'
import { eventBus } from '@metahuman/core/event-bus'
import { submitCoordinatorWork } from '@metahuman/core/queue'

const SERVICE_ID = 'robot-operator'
const CONTROLLER = 'robot-autonomy-controller'
const CHILDREN: RobotOperatorStimulusAgent[] = [CONTROLLER]
export const SUBCONSCIOUS_TICK_MS = 200
const LEGACY_SALIENCE_TICK_MS = 1_000
const BRIDGE_PERCEPTION_DEBOUNCE_MS = 80

function extractPerceptionChangeSignature(sessionId?: string | null): string {
  try {
    const bridge = summarizeEnvironmentBridgeState()
    const session = sessionId
      ? bridge.sessions.find(item => item.sessionId === sessionId)
      : [...bridge.sessions].sort((a, b) =>
          Number(b.status === 'connected') - Number(a.status === 'connected')
          || b.lastSeenAt.localeCompare(a.lastSeenAt),
        )[0]
    const obs = session?.latestObservation
    if (!obs) return 'none'
    const perc = obs.state?.perception as Record<string, unknown> | undefined
    const objs = Array.isArray(perc?.objects) ? perc!.objects : []
    const objSig = objs
      .slice(0, 12)
      .map(raw => {
        if (!raw || typeof raw !== 'object') return ''
        const o = raw as Record<string, unknown>
        const ident = o.identity && typeof o.identity === 'object' ? (o.identity as Record<string, unknown>) : null
        return `${String(o.trackId ?? '')}:${String(ident?.name ?? o.label ?? '')}:${String(ident?.state ?? '')}`
      })
      .join(',')
    const bodyEventTs = String(
      (obs.state?.bodyEvent as Record<string, unknown> | undefined)?.timestamp ?? '',
    )
    return `${session?.status ?? ''}:${String(perc?.frameCounter ?? '')}:${String(perc?.observedAt ?? '')}:${objSig}:${bodyEventTs}`
  } catch {
    return 'none'
  }
}

export async function run(): Promise<void> {
  const lock = acquireLock('agent-robot-operator', { exitOnSignal: false })
  initGlobalLogger(SERVICE_ID)
  let stopped = false
  let checking = false
  let pending = false
  let lastTaskId: string | undefined
  let lastAdmittedAt: string | undefined
  let semiAssessmentSince = Date.now()
  let previousMode: ReturnType<typeof getOperatorMode> | undefined
  let lastModeUpdatedAt: string | undefined
  let assessmentWasActive = false
  let assessmentTimer: ReturnType<typeof setTimeout> | undefined
  let salienceTickTimer: ReturnType<typeof setTimeout> | undefined
  let bridgeDebounceTimer: ReturnType<typeof setTimeout> | undefined
  let lastBridgeWakeMs = 0
  let lastPublishedKey: string | undefined
  let lastSaliencePublishMs = 0
  let lastSalienceActionKey: string | undefined
  let lastBodyConnected: boolean | undefined
  let lastPerceptionSignature: string | undefined

  // Refresh the activation baseline on standalone Active Operator boot when already in Semi or Full mode
  // so stale pre-boot assessments cannot bleed across restarts.
  const initialMode = getOperatorMode()
  if (initialMode === 'semi' || initialMode === 'full') {
    try {
      const refreshed = updateActiveOperatorConfig({ modeUpdatedAt: new Date().toISOString() })
      lastModeUpdatedAt = refreshed.modeUpdatedAt
    } catch (error) {
      console.error(`[${SERVICE_ID}] Failed to refresh activation baseline on startup:`, error)
    }
  }
  const clearAssessmentTimer = () => {
    if (assessmentTimer) clearTimeout(assessmentTimer)
    assessmentTimer = undefined
  }
  const clearSalienceTickTimer = () => {
    if (salienceTickTimer) clearTimeout(salienceTickTimer)
    salienceTickTimer = undefined
  }
  const clearBridgeDebounceTimer = () => {
    if (bridgeDebounceTimer) clearTimeout(bridgeDebounceTimer)
    bridgeDebounceTimer = undefined
  }
  const publish = (
    lifecycle: 'armed' | 'dormant' | 'admitting' | 'failed' | 'stopped',
    reason: string,
    salience?: LiveSalienceRuntimeSnapshot,
    reflexTransitionSig?: string,
  ) => {
    const config = loadRobotOperatorConfig()
    const mode = getOperatorMode()
    const children = Object.fromEntries(CHILDREN.map(id => [id, {
      id, enabled: config.enabled && isRobotOperatorChildEnabled(id), handler: `workflow.${id}`,
      graph: robotOperatorChildGraph(config, id),
      ...(id === CONTROLLER ? { lastTaskId, lastAdmittedAt, lastOutcome: reason } : {}),
    }])) as Record<RobotOperatorStimulusAgent, RobotOperatorChildRuntimeState>
    const payload = {
      mode,
      lifecycle,
      reason,
      children,
      ...(salience ? { salience } : {}),
    }
    const key = JSON.stringify(payload)
    if (key === lastPublishedKey) return
    if (salience && lifecycle === 'armed') {
      const actionKey = `${mode}:${lifecycle}:${salience.action}:${salience.selectedOperationId ?? ''}:${reflexTransitionSig ?? ''}`
      const now = Date.now()
      if (actionKey === lastSalienceActionKey && now - lastSaliencePublishMs < 2_000) {
        return
      }
      lastSalienceActionKey = actionKey
      lastSaliencePublishMs = now
    } else {
      lastSalienceActionKey = undefined
    }
    lastPublishedKey = key
    writeRobotOperatorRuntimeState(payload)
  }
  const waitForSemiAssessment = () => {
    const mode = getOperatorMode()
    if (mode !== 'semi') return false
    const minutes = loadActiveOperatorConfig().semiAssessmentMinutes
    const due = semiAssessmentSince + minutes * 60_000
    const remaining = due - Date.now()
    if (remaining <= 0) return false
    clearAssessmentTimer()
    assessmentTimer = setTimeout(() => { assessmentTimer = undefined; void assess() }, Math.min(remaining, 2_147_483_647))
    publish('armed', `Periodic Semi assessment every ${minutes} minutes; next assessment at ${new Date(due).toISOString()}`)
    return true
  }
  async function assess(): Promise<void> {
    if (stopped) return
    if (checking) { pending = true; return }
    checking = true
    clearAssessmentTimer()
    clearSalienceTickTimer()
    try {
      const config = loadRobotOperatorConfig()
      const activeOperatorConfig = loadActiveOperatorConfig()
      const mode = getOperatorMode()
      const modeUpdatedAt = activeOperatorConfig.modeUpdatedAt
      if (mode !== previousMode || (modeUpdatedAt && modeUpdatedAt !== lastModeUpdatedAt)) {
        previousMode = mode
        lastModeUpdatedAt = modeUpdatedAt
        semiAssessmentSince = Date.now()
      }
      if (!config.enabled || mode === 'reactive' || isSleepRuntimeActive() || !isRobotOperatorChildEnabled(CONTROLLER)) {
        semiAssessmentSince = Date.now()
        previousMode = mode
        lastModeUpdatedAt = modeUpdatedAt
        clearBridgeDebounceTimer()
        resetLiveSalienceGovernorState()
        publish('dormant', mode === 'reactive' ? 'Reactive mode' : 'Active Operator is inactive')
        return
      }
      const user = getCurrentlyActiveUser()
      if (!user || user.role !== 'owner') {
        semiAssessmentSince = Date.now()
        clearBridgeDebounceTimer()
        resetLiveSalienceGovernorState()
        publish('dormant', 'No active installation owner')
        return
      }
      const connection = readRobotOperatorBodyConnection(config.sessionId)
      lastBodyConnected = connection.connected
      const hasSubconsciousModel = getDefaultSubconsciousCoreModel() !== null
      if (hasSubconsciousModel) {
        lastPerceptionSignature = extractPerceptionChangeSignature(connection.sessionId)
      }
      const queue = readActiveQueueItems()
      const evaluating = queue.some(task => task.username === user.username && task.handler === `workflow.${CONTROLLER}`
        && ['queued', 'leased', 'waiting'].includes(task.state))
        || activeRobotExecutions(user.username).some(
          execution => execution.stimulusAgent === CONTROLLER
            && (execution.waitingReason !== 'user_or_autonomy' || execution.resumePending)
        )
      if (evaluating) { assessmentWasActive = true; publish('armed', 'Assessing operation activation'); return }
      if (assessmentWasActive) { assessmentWasActive = false; semiAssessmentSince = Date.now() }

      // Unified 5 Hz (`200 ms`) SubconsciousCore loop (or 1 Hz `salience_gru_v2` fallback) for
      // BOTH Semi-Auto and Full Auto:
      // - Semi-Auto integrates drives into [0..100%] bars scaled by `semiAssessmentMinutes`,
      //   triggering `workflow.robot-autonomy-controller` only when an operation hits 100% and resetting it to 0%.
      // - Full Auto executes parallel System-1 reflexes/modulations non-blockingly and gates System-2
      //   admission between `continue`, `stay_available`, and `propose_switch`.
      const hasSalienceModel = hasSubconsciousModel || getDefaultSalienceGruModel() !== null
      const tickIntervalMs = hasSubconsciousModel ? SUBCONSCIOUS_TICK_MS : LEGACY_SALIENCE_TICK_MS
      const shadowMode = activeOperatorConfig.salienceShadowMode === true
      let salienceProposal: Record<string, unknown> | undefined
      let semiTrigger: Record<string, unknown> | undefined
      let liveSalienceSnapshot: LiveSalienceRuntimeSnapshot | undefined

      if (hasSalienceModel && (mode === 'semi' || mode === 'full')) {
        const live = await evaluateLiveSalienceGovernor({
          username: user.username,
          mode,
          semiAssessmentMinutes: activeOperatorConfig.semiAssessmentMinutes,
          modeUpdatedAt,
          sessionId: connection.sessionId ?? undefined,
          bodyConnected: connection.connected,
          queueItems: queue,
        })

        const rr = live.salience.parallelReflexResult
        const reflexTransitionSig = rr && (rr.faceDispatched || rr.speechDelivered || rr.modulationApplied !== 'maintain')
          ? `${rr.mappedExpression ?? ''}:${rr.speechExecutionId ?? ''}:${rr.modulationApplied}`
          : ''

        if (mode === 'semi' && live.semiAccumulation) {
          const triggered = live.semiAccumulation.triggeredOperationIds
          liveSalienceSnapshot = {
            policyId: live.salience.policyId,
            action: triggered.length > 0 ? 'propose_switch' : live.salience.action,
            continueScore: live.salience.continueScore,
            stayAvailableScore: live.salience.stayAvailableScore,
            selectedOperationId: triggered[0] ?? null,
            reason: triggered.length > 0
              ? `Semi salience reached 100% for ${triggered[0]}`
              : `Semi accumulating salience (${activeOperatorConfig.semiAssessmentMinutes}m pace) — ${live.salience.reason}`,
            levels: triggered.length > 0 ? live.semiAccumulation.levelsAfterReset : live.semiAccumulation.levelsBeforeReset,
            gatedOperations: live.gate.gatedOperations,
            ...(modeUpdatedAt ? { modeUpdatedAt } : {}),
          }
          if (triggered.length === 0) {
            publish(
              'armed',
              `Salience Governor (${live.salience.policyId}, Semi ${activeOperatorConfig.semiAssessmentMinutes}m): accumulating`,
              liveSalienceSnapshot,
              reflexTransitionSig,
            )
            salienceTickTimer = setTimeout(() => { salienceTickTimer = undefined; void assess() }, tickIntervalMs)
            return
          }
          salienceProposal = {
            ...live.salience,
            action: 'propose_switch',
            selectedOperationId: triggered[0],
            shadowMode,
          }
          semiTrigger = { ...live.semiAccumulation }
        } else {
          const roundedLevels: Record<string, number> = {}
          for (const [k, v] of Object.entries(live.salience.operationScores)) {
            roundedLevels[k] = Math.max(0, Math.min(100, Math.round(v)))
          }
          liveSalienceSnapshot = {
            policyId: live.salience.policyId,
            action: live.salience.action,
            continueScore: live.salience.continueScore,
            stayAvailableScore: live.salience.stayAvailableScore,
            selectedOperationId: live.salience.selectedOperationId,
            reason: live.salience.reason,
            levels: roundedLevels,
            gatedOperations: live.gate.gatedOperations,
            ...(modeUpdatedAt ? { modeUpdatedAt } : {}),
          }
          salienceProposal = { ...live.salience, shadowMode }
          if (!shadowMode && live.salience.action !== 'propose_switch') {
            publish(
              'armed',
              `Salience Governor (${live.salience.policyId}): ${live.salience.action} — ${live.salience.reason}`,
              liveSalienceSnapshot,
              reflexTransitionSig,
            )
            salienceTickTimer = setTimeout(() => { salienceTickTimer = undefined; void assess() }, tickIntervalMs)
            return
          }
        }
      } else if (waitForSemiAssessment()) {
        return
      }

      await loadGraphForMode(config.robotAutonomyControllerGraph, user.username)
      // Re-read mode after asynchronous graph loading; Mode Controller owns admission.
      if (stopped || getOperatorMode() === 'reactive') return
      const currentConnection = readRobotOperatorBodyConnection(connection.sessionId ?? undefined)
      if (!hasSalienceModel && waitForSemiAssessment()) return
      semiAssessmentSince = Date.now()
      const cycleId = randomUUID()
      publish('admitting', 'Activation assessment', liveSalienceSnapshot)
      const task = await submitCoordinatorWork({ type: 'generic', handler: `workflow.${CONTROLLER}`,
        resource: 'system', source: 'autonomy', priority: 'low', username: user.username,
        cognitiveMode: 'environment', input: {
          agentId: CONTROLLER,
          triggeredBy: SERVICE_ID,
          cycleId,
          sessionId: currentConnection.sessionId ?? undefined,
          ...(salienceProposal ? { salienceProposal } : {}),
          ...(semiTrigger ? { semiTrigger } : {}),
        }, correlationId: cycleId,
        idempotencyKey: `${SERVICE_ID}:assessment:${user.username}:${cycleId}`, maxAttempts: 1,
        metadata: {
          producer: SERVICE_ID,
          childAgent: CONTROLLER,
          admission: 'activation-assessment',
          ...(salienceProposal ? { salienceProposal } : {}),
        } })
      lastTaskId = task.id
      lastAdmittedAt = new Date().toISOString()
      assessmentWasActive = true
      publish('armed', 'Assessing operation activation', liveSalienceSnapshot)
    } catch (error) {
      console.error(`[${SERVICE_ID}] Activation assessment admission failed:`, error)
      if (stopped) return
      const config = loadRobotOperatorConfig()
      const mode = getOperatorMode()
      if (!config.enabled || mode === 'reactive' || isSleepRuntimeActive() || !isRobotOperatorChildEnabled(CONTROLLER)) {
        publish('dormant', mode === 'reactive' ? 'Reactive mode' : 'Active Operator is inactive')
        return
      }
      publish('failed', (error as Error).message)
    } finally {
      checking = false
      if (pending) { pending = false; void assess() }
    }
  }
  const watchers: fs.FSWatcher[] = []
  const watchDirectory = (dir: string, listener: fs.WatchListener<string>) => {
    fs.mkdirSync(dir, { recursive: true })
    const watcher = fs.watch(dir, listener)
    watcher.on('error', error => {
      console.error(`[${SERVICE_ID}] File watcher error for ${dir}:`, error)
    })
    watchers.push(watcher)
    return watcher
  }
  const configurationVersions = new Map<string, string | null>()
  const readConfiguration = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  const configurationChanged = (file: string) => {
    const current = readConfiguration(file)
    if (configurationVersions.has(file) && configurationVersions.get(file) === current) return
    configurationVersions.set(file, current)
    void assess()
  }
  const watchFilesInDir = (dir: string, filenames: string[]) => {
    const targets = new Map(filenames.map(name => [name, path.join(dir, name)]))
    for (const file of targets.values()) configurationVersions.set(file, readConfiguration(file))
    watchDirectory(dir, (_event, name) => {
      const target = name ? targets.get(name.toString()) : undefined
      if (target) configurationChanged(target)
    })
  }
  const bufferNotificationsDir = path.join(systemPaths.run, 'buffer-notifications')
  const cognitiveGraphsDir = path.join(systemPaths.etc, 'cognitive-graphs')
  const customGraphsDir = path.join(cognitiveGraphsDir, 'custom')
  const handleGraphChange = (dir: string): fs.WatchListener<string> => (_event, name) => {
    const filename = name?.toString()
    if (filename === `${loadRobotOperatorConfig().robotAutonomyControllerGraph}-mode.json`) {
      configurationChanged(path.join(dir, filename))
    }
  }
  watchDirectory(systemPaths.run, (_event, name) => {
    if (name?.toString() !== 'environment-bridge-state.json') return
    const config = loadRobotOperatorConfig()
    const mode = getOperatorMode()
    if (!config.enabled || mode === 'reactive' || isSleepRuntimeActive() || !isRobotOperatorChildEnabled(CONTROLLER)) return
    const nextConnection = readRobotOperatorBodyConnection(config.sessionId)
    const connectionChanged = lastBodyConnected !== undefined && nextConnection.connected !== lastBodyConnected
    lastBodyConnected = nextConnection.connected
    if (connectionChanged) {
      clearBridgeDebounceTimer()
      lastBridgeWakeMs = Date.now()
      void assess()
      return
    }
    if (getDefaultSubconsciousCoreModel() === null) return
    const nextPerceptionSig = extractPerceptionChangeSignature(nextConnection.sessionId)
    if (nextPerceptionSig === lastPerceptionSignature) return
    lastPerceptionSignature = nextPerceptionSig
    if (bridgeDebounceTimer) return
    const elapsed = Date.now() - lastBridgeWakeMs
    const delayMs = Math.max(BRIDGE_PERCEPTION_DEBOUNCE_MS, BRIDGE_PERCEPTION_DEBOUNCE_MS - elapsed)
    bridgeDebounceTimer = setTimeout(() => {
      bridgeDebounceTimer = undefined
      lastBridgeWakeMs = Date.now()
      void assess()
    }, delayMs)
  })
  watchDirectory(bufferNotificationsDir, (_event, name) => {
    if (getOperatorMode() === 'reactive') return
    const filename = name?.toString() ?? ''
    if (filename.endsWith('-inner.notify') || filename.endsWith('-system.notify')) return
    void assess()
  })
  watchFilesInDir(path.dirname(SLEEP_RUNTIME_FILE), [path.basename(SLEEP_RUNTIME_FILE)])
  watchFilesInDir(systemPaths.run, ['active-operator-config.json'])
  watchFilesInDir(systemPaths.etc, ['active-operator.json', 'services.json', 'agents.json'])
  const relevantTerminalHandlers = new Set<string>([
    `workflow.${CONTROLLER}`,
    'environment.command',
    'environment.conversation',
    'tts.robot-speech',
  ])
  const unsubscribeEvents = eventBus.subscribe(event => {
    if (stopped) return
    if (event.event === 'graph.execution.completed') {
      void assess()
      return
    }
    if (event.event === 'queue.task_terminal') {
      const handler = typeof event.data?.handler === 'string' ? event.data.handler : ''
      const producer = typeof event.data?.producer === 'string' ? event.data.producer : ''
      if (
        handler === `workflow.${CONTROLLER}`
        || (getOperatorMode() !== 'reactive' && (producer === CONTROLLER || relevantTerminalHandlers.has(handler)))
      ) {
        void assess()
      }
    }
  })
  let customGraphsWatcher: fs.FSWatcher | undefined
  if (fs.existsSync(customGraphsDir)) {
    customGraphsWatcher = watchDirectory(customGraphsDir, handleGraphChange(customGraphsDir))
  }
  watchDirectory(cognitiveGraphsDir, (event, name) => {
    if (name?.toString() === 'custom' && !customGraphsWatcher && fs.existsSync(customGraphsDir)) {
      customGraphsWatcher = watchDirectory(customGraphsDir, handleGraphChange(customGraphsDir))
    }
    handleGraphChange(cognitiveGraphsDir)(event, name)
  })
  const unsubscribe = onAuthenticatedSessionChange(() => { void assess() })
  let finish!: () => void
  const ended = new Promise<void>(resolve => { finish = resolve })
  const shutdown = () => {
    stopped = true
    clearAssessmentTimer()
    clearSalienceTickTimer()
    clearBridgeDebounceTimer()
    publish('stopped', 'Shutdown')
    finish()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  void assess()
  try { await ended } finally {
    unsubscribe()
    unsubscribeEvents()
    for (const watcher of watchers) {
      watcher.removeAllListeners()
      try { watcher.close() } catch {}
    }
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
    lock.release()
  }
}
export default run
