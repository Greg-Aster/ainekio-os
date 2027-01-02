import { readEnvironmentBridgeState, summarizeEnvironmentBridgeState } from '../environment-interface/store.js'
import { currentEnvironmentPerception, retainedEnvironmentPerception, type EnvironmentPerception } from '../environment-interface/perception.js'
import {
  summarizeDepthSpatialClearance,
  type ActiveTaskState,
  type EnvironmentTaskProgram,
} from '../environment-interface/active-task.js'
import { getEnvironmentBridgeDiagnosticsSnapshot } from '../environment-interface/diagnostics.js'
import { getQueueManager } from '../queue/index.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import { ExecutionCheckpointer } from '../durable-execution/checkpointer.js'

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const isSafeObjectKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(value)
const parseJsonOrNull = (value: unknown): unknown => {
  if (typeof value !== 'string' || !value.trim()) return null
  try { return JSON.parse(value) } catch { return null }
}
const record = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null
const age = (value: unknown, now: number): number | null => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) && at <= now ? now - at : null
}
const controls = (value: unknown) => Object.fromEntries(Object.entries(record(value))
  .filter(([key]) => ['type', 'command', 'name', 'gait', 'dir', 'direction', 'continuous', 'speed', 'stride', 'rate', 'forward', 'turn', 'steps', 'units', 'durationMs'].includes(key)))

function connectedSensor(robot: Record<string, any>, connection: string | undefined, imu: Record<string, any>) {
  return connection === 'connected' && robot.connection_state === 'online' && imu.available === true
}

function extractLiveRobotWarnings(robot: Record<string, any>, connected: boolean) {
  if (!connected) return undefined
  const summary = record(robot.obd2_summary)
  const status = record(robot.status)
  const lamps = Array.isArray(summary.lamps)
    ? summary.lamps
        .filter((item: unknown) => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .slice(0, 5)
        .map((item: Record<string, any>) => ({
          ...(typeof item.key === 'string' ? { key: item.key.slice(0, 32) } : {}),
          ...(typeof item.label === 'string' ? { label: item.label.slice(0, 48) } : {}),
          level: item.level === 'red' ? 'red' : 'amber',
        }))
    : []
  const codes = Array.isArray(summary.codes)
    ? summary.codes
        .filter((item: unknown) => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .slice(0, 8)
        .map((item: Record<string, any>) => ({
          ...(typeof item.code === 'string' ? { code: item.code.slice(0, 16) } : {}),
          ...(typeof item.lamp === 'string' ? { lamp: item.lamp.slice(0, 32) } : {}),
          severity: item.severity === 'red' ? 'red' : 'amber',
          ...(typeof item.title === 'string' ? { title: item.title.slice(0, 160) } : {}),
          ...(typeof item.joint_id === 'number' && Number.isInteger(item.joint_id) ? { jointId: item.joint_id } : {}),
        }))
    : []
  const hasGatewayObdKey = Object.hasOwn(robot, 'obd2_summary')
  const outputFault = status.output_fault === true
  const thermalMask = typeof status.thermal_cutoff_mask === 'number' && Number.isFinite(status.thermal_cutoff_mask) && status.thermal_cutoff_mask > 0
    ? status.thermal_cutoff_mask
    : 0
  const stalledJoints = Array.isArray(status.stalled_joints)
    ? status.stalled_joints.filter((j: unknown): j is number => typeof j === 'number' && Number.isInteger(j)).slice(0, 12)
    : []
  if (!lamps.length && !codes.length && !outputFault && thermalMask === 0 && (hasGatewayObdKey || stalledJoints.length === 0)) {
    return undefined
  }
  const fallbackLamps = [...lamps]
  const pushFallbackLamp = (key: string, label: string, level: 'amber' | 'red') => {
    if (!fallbackLamps.some(l => l.key === key || l.label === label) && fallbackLamps.length < 5) {
      fallbackLamps.push({ key, label, level })
    }
  }
  if (outputFault) pushFallbackLamp('botgine', 'Check Bot-gine', 'red')
  if (thermalMask > 0) pushFallbackLamp('paw_trac', 'Paw-Trac', 'red')
  else if (!hasGatewayObdKey && stalledJoints.length > 0) pushFallbackLamp('paw_trac', 'Paw-Trac', 'amber')
  const mil = summary.mil === 'red' || outputFault || thermalMask > 0 ? 'red' : 'amber'
  return {
    mil,
    activeCount: typeof summary.active_count === 'number' ? summary.active_count : codes.length,
    ...(fallbackLamps.length ? { lamps: fallbackLamps } : {}),
    ...(codes.length ? { codes } : {}),
  }
}

function readStepActiveBehavior(
  store: ReturnType<typeof openExecutionStore>,
  executionId: string,
  status: string,
  sessionId: string,
): { at: number; state: ActiveTaskState; program: EnvironmentTaskProgram } | null {
  if (!['running', 'waiting'].includes(status)) return null
  const step = store.readStepState<{ activeBehavior?: unknown }>(executionId)
  const behavior = step?.state?.activeBehavior
  if (!behavior || typeof behavior !== 'object' || Array.isArray(behavior)) return null
  const candidate = behavior as Record<string, unknown>
  if (typeof candidate.sessionId === 'string' && candidate.sessionId !== sessionId) return null
  if (!candidate.state || typeof candidate.state !== 'object' || !candidate.program || typeof candidate.program !== 'object') {
    return null
  }
  return {
    at: typeof candidate.at === 'number' && Number.isFinite(candidate.at) ? candidate.at : step.updatedAt,
    state: candidate.state as ActiveTaskState,
    program: candidate.program as EnvironmentTaskProgram,
  }
}

/** Read-time facts only. No writes, subscriptions, inference, or execution admission. */
export async function readRobotStatusLive(username: string, requestedSessionId?: string, now = Date.now()) {
  const bridge = readEnvironmentBridgeState()
  const sessions = summarizeEnvironmentBridgeState(bridge).sessions
  // An explicitly selected session is never replaced by another connected robot.
  const session = requestedSessionId ? sessions.find(item => item.sessionId === requestedSessionId)
    : [...sessions].sort((a, b) => Number(b.status === 'connected') - Number(a.status === 'connected')
      || b.lastSeenAt.localeCompare(a.lastSeenAt))[0]
  const observation = session?.latestObservation
  const state = record(observation?.state)
  const body = record(state.body)
  const gatewayRobots = record(record(state.gateway).robots)
  const robot = isSafeObjectKey(body.robotId) && Object.hasOwn(gatewayRobots, body.robotId)
    ? record(gatewayRobots[body.robotId])
    : {}
  const imu = record(record(robot.status).imu)
  const imuAgeMs = number(imu.age_us) === null || age(imu.received_at, now) === null ? null
    : imu.age_us / 1000 + age(imu.received_at, now)!
  const imuAvailable = connectedSensor(robot, session?.status, imu)
  const gatewayInstance = record(state.activeMovementUpdates).gatewayInstance ?? null
  const connected = session?.status === 'connected' && robot.connection_state === 'online'
  const diagnostics = getEnvironmentBridgeDiagnosticsSnapshot().sessions.find(item => item.sessionId === session?.sessionId)
  const raw = state.perception as EnvironmentPerception | undefined
  const perception = connected ? currentEnvironmentPerception(observation, raw, now) : null
  const health = record(state.recognition)
  const metrics = diagnostics?.recognition
  const matchingMetrics = metrics?.robotId === body.robotId && metrics?.epoch === robot.epoch
    && metrics?.gatewayInstance === gatewayInstance ? metrics : undefined
  const processing = matchingMetrics && (!health.reportedAt || Date.parse(matchingMetrics.reportedAt) > Date.parse(health.reportedAt))
    ? matchingMetrics.processing : health
  const processingAt = processing === health ? health.reportedAt : matchingMetrics?.reportedAt
  const healthAge = age(processingAt, now)
  const cameraFrames = record(robot.camera_frames)
  const frameAge = number(cameraFrames.age_ms)
  const observationAge = age(observation?.timestamp, now)
  const snapshotFrameAgeMs = frameAge === null || observationAge === null ? null : frameAge + observationAge
  // Recognition telemetry can carry newer frame evidence without replacing the
  // full gateway snapshot. Expired recognition still records a received frame;
  // validate its session at receipt time, then age that evidence at read time.
  const receivedPerception = perception ?? (connected && raw
    ? retainedEnvironmentPerception(observation, raw, now) : null)
  const recognitionFrameAgeMs = age(receivedPerception?.observedAt, now)
  const newerRecognitionFrame = recognitionFrameAgeMs !== null
    && (snapshotFrameAgeMs === null || recognitionFrameAgeMs < snapshotFrameAgeMs)
  const receivingAgeMs = newerRecognitionFrame ? recognitionFrameAgeMs : snapshotFrameAgeMs
  const maxFrameAgeMs = number(health.maxFrameAgeMs)
  const configuredFps = number(cameraFrames.fps) ?? number(health.cameraFps)
  const processedFps = number(processing.processedFps) ?? number(health.processedFps)
  const processedCount = number(processing.processedFrames) ?? number(health.processedFrames)
    ?? number(processing.receivedFrames) ?? number(health.receivedFrames)
  const reportedObservationAgeMs = number(processing.observationAgeMs) ?? number(health.observationAgeMs) ?? 0
  const configuredIntervalMs = configuredFps !== null && configuredFps > 0 ? 1000 / configuredFps : 0
  const activeSpanMs = processedFps !== null && processedFps > 0 && processedCount !== null && processedCount >= 2
    ? Math.max(0, (processedCount * 1000) / processedFps - reportedObservationAgeMs) : 0
  const observedIntervalMs = activeSpanMs > 0 && processedCount !== null && processedCount >= 2
    ? activeSpanMs / (processedCount - 1) : 0
  const receivingWindowMs = maxFrameAgeMs === null ? null
    : Math.max(maxFrameAgeMs, Math.max(configuredIntervalMs, observedIntervalMs) * 2)
  const enabled = typeof health.enabled === 'boolean' ? health.enabled : null
  const failure = record(observation?.metadata?.recognitionFailure)
  const failureCurrent = failure.gatewayInstance === gatewayInstance && failure.robotId === body.robotId && failure.epoch === robot.epoch
    && (!raw || Date.parse(observation!.timestamp) >= Date.parse(raw.observedAt))
  const recognitionState = !connected ? 'disconnected' : enabled === false ? 'disabled'
    : failureCurrent ? 'error' : perception ? 'fresh' : receivedPerception ? 'stale' : 'unavailable'
  const objects = perception && enabled !== false && !failureCurrent
    ? perception.objects.map(item => ({
      label: item.label, box: item.box ?? null, ...(item.trackId ? { trackId: item.trackId } : {}), detectionConfidence: item.score ?? null, identity: item.identity ? {
        ...item.identity,
        ...('faceAgeMs' in item.identity ? { faceAgeMs: item.identity.faceAgeMs + (age(perception.observedAt, now) ?? 0) } : {}),
      } : null,
    })) : null
  const people = objects?.filter(item => item.label.toLowerCase() === 'person') ?? null
  const manager = getQueueManager()
  const work = manager.getAllTasks().filter(item => item.username === username && item.type === 'environment_command'
    && item.input.sessionId === session?.sessionId && !['speak', 'faceExpression', 'captureImage', 'sendText'].includes(String(item.input.type)))
  const store = openExecutionStore(username)
  try {
    const projected = store.projectedTasks(username).currentTask
    const ids = new Set(work.filter(item => ['queued', 'leased', 'waiting'].includes(item.state)).map(item => item.durable?.executionId).filter(Boolean))
    if (projected) ids.add(projected.executionId)
    const executions = []
    for (const id of ids) {
      if (!id) continue
      const rec = store.find(id)
      if (!rec) continue
      const task = store.task(id)
      let saved: { at: number; state: ActiveTaskState; program: EnvironmentTaskProgram } | null = null
      if (session) {
        saved = readStepActiveBehavior(store, id, rec.status, session.sessionId)
        if (!saved) {
          const reader = new ExecutionCheckpointer(store, { executionId: id, owner: 'status-read', generation: 0 })
          saved = await reader.activeBehaviorSnapshot<ActiveTaskState, EnvironmentTaskProgram>(session.sessionId)
        }
      }
      const owned = work.filter(item => item.durable?.executionId === id)
      const events = store.events(id)
      const commands = store.dispatches(id).filter(effect => effect.actionId && record(record(effect.payload).input).sessionId === session?.sessionId)
        .filter(effect => !['speak', 'faceExpression', 'captureImage', 'sendText'].includes(record(record(effect.payload).input).type))
        .map(effect => {
          const input = record(record(effect.payload).input)
          const receipt = events.filter(event => event.kind === 'physical_result' && event.actionId === effect.actionId).at(-1)
          const feedback = record(record(receipt?.payload).feedback)
          const terminal = feedback.actionId === effect.actionId && ['completed', 'cancelled', 'failed', 'rejected', 'expired'].includes(feedback.type)
          const queued = owned.find(item => item.input.id === effect.actionId)
          return { actionId: effect.actionId, dispatchStatus: effect.status, commanded: controls(input),
            workState: queued?.state ?? null, startedAt: queued?.startedAt ?? null,
            cancellationRequestedAt: queued?.cancellationRequestedAt ?? null,
            termination: terminal ? 'terminal_receipt' : feedback.type === 'outcome_unknown' && feedback.data?.executionEnded === true ? 'session_ended'
              : feedback.type === 'outcome_unknown' ? 'unknown'
              : queued?.cancellationRequestedAt ? 'requested' : 'unconfirmed',
            receipt: receipt ? { eventId: receipt.eventId, type: feedback.type, timestamp: feedback.timestamp } : null }
        }).filter(command => !['terminal_receipt', 'session_ended'].includes(command.termination)
          || [task?.actionId, saved?.state.motionId, saved?.state.completedActionId].includes(command.actionId))
      if (!saved && !owned.length && !commands.length && task?.personResume?.sessionId !== session?.sessionId) continue
      const active = saved?.state
      const step = saved?.program.steps[active?.stepIndex ?? 0]
      const loss = active?.personLoss
      const candidateFresh = loss?.candidateFrame && loss.lastExpiresAt && loss.lastExpiresAt > now && loss.expiresAt > now
      executions.push({ executionId: id, status: rec.status, objective: task?.objective ?? null,
        completionCriteria: task?.completionCriteria ?? null,
        behavior: active ? { stepIndex: active.stepIndex, kind: step?.kind ?? null,
          target: step?.kind === 'behavior' ? step.target : null,
          completionCriteria: step?.kind === 'behavior' ? step.completionCriteria ?? null : null,
          tracking: active.done ? 'ended' : loss ? candidateFresh ? 'awaiting_operator_confirmation'
            : now >= loss.expiresAt ? 'observation_window_expired' : 'lost'
            : perception ? 'observing' : 'feedback_unavailable',
          candidate: candidateFresh ? { frame: loss!.candidateFrame, identityContinuity: 'unverified' } : null,
          commanded: controls(active.action), pendingSteering: parseJsonOrNull(active.pendingControls?.controls),
          acknowledgedSteering: parseJsonOrNull(active.acknowledgedControls),
          finishRequestedAt: active.finishRequestedAt ?? null, cancellationRequestedAt: active.cancellationRequestedAt ?? null } : null,
        commands, unresolvedActionIds: commands.filter(command => !['terminal_receipt', 'session_ended'].includes(command.termination)).map(command => command.actionId),
        ownership: owned.filter(item => item.bodyLease).map(item => ({ actionId: item.input.id,
          lease: item.bodyLease, currentCoordinatorOwner: manager.hasCurrentBodyLease(item.id) })),
      })
    }
    const warnings = extractLiveRobotWarnings(robot, connected)
    return {
      readAt: new Date(now).toISOString(), sessionId: session?.sessionId ?? requestedSessionId ?? null,
      robotId: body.robotId ?? null, gatewayInstance, epoch: robot.epoch ?? null,
      activeFace: connected && body.authenticated && typeof body.activeFace === 'string' ? body.activeFace : null,
      connection: session?.status ?? 'unavailable', sourceObservationAt: observation?.timestamp ?? null,
      ...(warnings ? { warnings } : {}),
      camera: { enabled: null, ready: typeof body.cameraReady === 'boolean' ? body.cameraReady : null,
        receivingFrames: connected && receivingAgeMs !== null && receivingWindowMs !== null
          ? receivingAgeMs < receivingWindowMs : null, lastFrameAgeMs: receivingAgeMs, receivedFrames: number(cameraFrames.received),
        frameCounter: newerRecognitionFrame ? receivedPerception!.frameCounter : cameraFrames.counter ?? null },
      recognition: { enabled, status: recognitionState, observedAt: raw?.observedAt ?? null,
        sourceFrame: raw ? { robotId: raw.robotId, gatewayInstance: raw.gatewayInstance,
          epoch: raw.epoch, counter: raw.frameCounter, timeBasis: raw.timeBasis } : null,
        observationAgeMs: age(raw?.observedAt, now), expiresAt: raw?.expiresAt ?? null,
        processingReportedAt: processingAt ?? null, processingAgeMs: healthAge,
        processedFps: number(processing.processedFps), freshResultsPerSecond: number(processing.freshFps),
        rateBasis: 'since_first_frame', rateScope: 'gateway_recognition_worker', receivedFrames: number(processing.receivedFrames), errors: number(processing.errors),
        inferenceMs: number(processing.inferenceMs), error: failureCurrent ? failure.reason : null,
        model: raw?.model ?? null, backend: raw?.backend ?? null, queryId: raw?.queryId ?? null,
        visionOperations: health.visionOperations ?? [], visionTarget: health.visionTarget ?? null,
        summary: objects ? perception!.summary : null, objectCount: objects?.length ?? null, objects,
        peopleCount: people?.length ?? null, people,
        uncertainties: raw?.uncertainties ?? [], identityVerification: 'estimates_only' },
      movement: (() => {
        const loc = record(state.locomotionMeasurement)
        const pos = record(loc.position)
        const posAge = age(pos.observedAt, now)
        const posFresh = connected && pos.available === true && posAge !== null && (!pos.expiresAt || now < Date.parse(pos.expiresAt))
          && number(pos.xMetres) !== null && number(pos.yMetres) !== null
        return {
          source: 'gateway_command_state', observedAt: observation?.timestamp ?? null,
          motorOutput: Object.keys(record(robot.status)).length ? {
            output_ready: robot.status.output_ready ?? null,
            servoPwmOutputEnabled: robot.status.output_armed ?? null,
            output_fault: robot.status.output_fault ?? null,
            timestamp: robot.status.status_received_at ?? null,
          } : null,
          commanded: { ...controls(robot.active_walk), ...controls(robot.body_command) }, activeWalkSequence: robot.active_walk_sequence ?? null,
          bodyCommandSequence: robot.body_command_sequence ?? null,
          measuredPhysicalMotion: posFresh
            ? { available: true, xMetres: number(pos.xMetres), yMetres: number(pos.yMetres),
                headingDegrees: number(pos.headingDegrees), observedAt: pos.observedAt ?? null, ageMs: posAge }
            : { available: false },
          physicalRestConfirmed: false,
        }
      })(),
      power: { voltage: number(record(robot.status).vbat),
        monitorReady: typeof record(robot.status).power_monitor_ready === 'boolean' ? robot.status.power_monitor_ready : null,
        observedAt: record(robot.status).status_received_at ?? null },
      sensing: (() => {
        const loc = record(state.locomotionMeasurement)
        const pos = record(loc.position)
        const target = record(loc.target)
        const posAge = age(pos.observedAt, now)
        const clearance = connected && pos.reason !== 'measurement_session_changed' && (posAge === null || posAge <= 10_000)
          ? summarizeDepthSpatialClearance(pos as any)
          : null
        const targetAge = age(target.observedAt, now)
        const targetRange = number(target.rangeMetres ?? target.distanceMeters)
        const targetFresh = connected && target.available === true && targetRange !== null && targetAge !== null
          && (!target.expiresAt || now < Date.parse(target.expiresAt))
        return {
          orientation: { available: imuAvailable,
            ...(Object.keys(imu).length ? { quaternionWXYZ: imu.orientation_wxyz ?? null, frame: imu.frame ?? null, headingReference: 'none',
              sampleTimeUs: number(imu.timestamp_us), receivedAt: imu.received_at ?? null, ageMs: imuAgeMs,
              freshAtSource: imu.fresh === true, calibrationApplied: imu.calibration_applied === true,
              startup: imu.startup ?? null, gyroRecovery: imu.gyro_recovery ?? null,
              accelerationRecovery: imu.acceleration_recovery ?? null }
              : { reason: 'No timestamped orientation measurement exposed by the current adapter' }) },
          imu: { available: imuAvailable, angularRateRadS: imu.angular_rate_rad_s ?? null,
            accelerationMS2: imu.acceleration_m_s2 ?? null, accelerationIncludesGravity: true,
            frame: imu.frame ?? null, bootId: imu.boot_id ?? null, sampleTimeUs: number(imu.timestamp_us),
            receivedAt: imu.received_at ?? null, ageMs: imuAgeMs, freshAtSource: imu.fresh === true,
            calibrationApplied: imu.calibration_applied === true },
          balance: record(robot.status).balance ?? null,
          distance: targetFresh
            ? { available: true, targetRangeMetres: targetRange, source: target.source ?? null,
                observedAt: target.observedAt ?? null, ageMs: targetAge }
            : { available: false },
          obstacleClearance: clearance
            ? { available: true, centerMetres: clearance.centerMetres, leftMetres: clearance.leftMetres,
                rightMetres: clearance.rightMetres, openTurnDirection: clearance.openTurnDirection,
                observedAt: pos.observedAt ?? observation?.timestamp ?? null, ageMs: posAge }
            : { available: false },
        }
      })(),
      control: { lastBodyCommandSource: robot.body_command_source ?? null,
        gatewayCommandSequence: robot.body_command_sequence ?? null,
        lastCoordinatorLease: work.find(item => item.bodyLease && manager.hasCurrentBodyLease(item.id))?.bodyLease ?? null,
        observedAt: observation?.timestamp ?? null },
      executions,
    }
  } finally { store.close() }
}
