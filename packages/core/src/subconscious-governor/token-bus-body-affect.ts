import { loadConfig as loadActiveOperatorConfig } from '../active-operator/state-persister.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import type { EnvironmentPerception } from '../environment-interface/perception.js';
import type { EnvironmentObservation } from '../environment-interface/types.js';
import type { PersonaCore } from '../auth/identity.js';
import type { RobotAutonomyActivityRecord } from '../nodes/robot-operator/autonomy-activity-history.node.js';
import type { AutonomyMode, QueuedTask } from '../queue/types.js';
import { readRobotOperatorBodyConnection } from '../robot/robot-operator.js';
import { isWithinSleepWindow, loadSleepConfig, type SleepConfig } from '../settings/sleep-config.js';
import { isSleepRuntimeActive } from '../settings/sleep-runtime.js';
import { readFactualQuietHours } from '../environment-interface/tool-loop.js';
import { storageClient } from '../storage/storage-client.js';
import { isImplausibleCompanionAffordanceLabel } from '../types/environment.js';
import { ENVIRONMENT_TRANSITION_WINDOW_MS } from './foreground-mind.js';
import { getSemanticEmbeddingSync } from './semantic-cache.js';
import {
  BODY_COMPUTE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  type BodyAndComputeToken,
  type ForegroundHumanPresenceState,
  type ForegroundMindState,
  type PersonaAffectToken,
  type SceneEntityToken,
} from './types.js';
import {
  DAYDREAM_RESIDUE_MS,
  OVERNIGHT_DREAM_RESIDUE_MS,
  UNSAFE_KEYS,
  asObj,
  clamp,
  clamp01,
  compactText,
  finiteNum,
  parseTsMs,
  resolveLocalFractionalHour,
} from './token-bus-cache.js';
import { detectActiveTtsSpeaking } from './token-bus-loaders.js';

export function assembleBodyAndComputeToken(params: {
  username: string;
  sessionId: string | null;
  connected: boolean;
  observation: EnvironmentObservation | null | undefined;
  currentTask: ExecutionObjective | null;
  queueItems: QueuedTask[];
  activity: RobotAutonomyActivityRecord[];
  secSinceHumanSpeech: number | null;
  openUserRequest: boolean;
  speakingAloudOverride?: boolean;
  dtSeconds: number;
  nowMs: number;
  lastEscalationAtMs?: number | null;
}): BodyAndComputeToken {
  const scalars = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
  const st = asObj(params.observation?.state);
  const bodyRec = asObj(st?.body);
  const power = asObj(st?.power);
  const imu = asObj(st?.imu);
  const gateway = asObj(st?.gateway);
  const robotsMap = asObj(gateway?.robots);
  const robotId = typeof bodyRec?.robotId === 'string' && !UNSAFE_KEYS.has(bodyRec.robotId)
    ? bodyRec.robotId
    : null;
  const selectedRobot = asObj(gateway?.selectedRobot)
    ?? (robotId && robotsMap && Object.hasOwn(robotsMap, robotId) ? asObj(robotsMap[robotId]) : null);
  const robotStatus = asObj(selectedRobot?.status);
  const robotImu = asObj(robotStatus?.imu);
  const locoMeas = asObj(st?.locomotionMeasurement);
  const locoTarget = asObj(locoMeas?.target);
  const activeMotion = asObj(st?.activeMotion);
  const spatial = params.observation?.state?.spatialCuriosity;
  const spatialRec = asObj(spatial);

  const connected = params.connected;
  const cameraReady = connected && Boolean(
    bodyRec?.cameraReady ?? params.observation?.capabilities?.visual ?? (st?.perception !== undefined),
  );
  const motionAvailable = connected && Boolean(
    bodyRec?.motionAvailable
    ?? params.observation?.capabilities?.movement
    ?? (params.observation?.capabilities?.actions?.includes('move')),
  );

  const rawMode = typeof selectedRobot?.mode === 'string' ? selectedRobot.mode.toLowerCase() : '';
  const activeMotionKind = typeof activeMotion?.kind === 'string'
    ? activeMotion.kind.toLowerCase()
    : typeof activeMotion?.type === 'string'
      ? activeMotion.type.toLowerCase()
      : '';

  const activeFreestyle = connected && Boolean(
    st?.activeFreestyle === true
    || selectedRobot?.active_freestyle === true
    || rawMode === 'freestyle'
    || activeMotionKind === 'freestyle'
    || activeMotionKind === 'requestmotion'
    || (params.currentTask?.selectedAction?.type === 'requestMotion' && params.currentTask.actionStatus === 'running'),
  );

  const activeTurn = connected && Boolean(
    st?.activeTurn === true
    || st?.turning === true
    || selectedRobot?.active_turn === true
    || rawMode === 'turning'
    || activeMotionKind === 'turn'
    || activeMotionKind === 'relative_turn'
    || (params.currentTask?.selectedAction?.type === 'move'
      && params.currentTask.actionStatus === 'running'
      && (params.currentTask.selectedAction.direction === 'left' || params.currentTask.selectedAction.direction === 'right')
      && st?.activeWalk !== true),
  );

  const explicitWalkFlag = Boolean(
    st?.activeWalk === true
    || st?.walking === true
    || selectedRobot?.active_walk === true
    || rawMode === 'walking'
    || activeMotionKind === 'walk'
    || activeMotionKind === 'approach'
    || activeMotionKind === 'follow',
  );

  const genericMoving = connected && Boolean(
    explicitWalkFlag
    || activeTurn
    || activeFreestyle
    || st?.moving === true
    || locoMeas?.moving === true
    || Boolean(st?.activeMotion)
    || selectedRobot?.active_motion === true
    || rawMode === 'moving',
  );

  const activeWalk = connected && (explicitWalkFlag || (genericMoving && !activeTurn && !activeFreestyle));

  const rawForwardSpeed = finiteNum(
    st?.forwardSpeed
    ?? activeMotion?.forward
    ?? activeMotion?.speed
    ?? selectedRobot?.forward_speed
    ?? locoMeas?.forwardSpeed,
  );
  const forwardSpeedNorm = connected
    ? rawForwardSpeed !== null
      ? clamp(rawForwardSpeed > 1.5 ? rawForwardSpeed / 100 : rawForwardSpeed, -1, 1)
      : activeWalk
        ? 0.5
        : 0
    : 0;

  const rawTurnRate = finiteNum(
    st?.turnRate
    ?? activeMotion?.turn
    ?? activeMotion?.rate
    ?? selectedRobot?.turn_rate,
  );
  const turnRateNorm = connected
    ? rawTurnRate !== null
      ? clamp(Math.abs(rawTurnRate) > 1.5 ? rawTurnRate / 100 : rawTurnRate, -1, 1)
      : activeTurn
        ? 0.5
        : 0
    : 0;

  const rollDeg = connected
    ? finiteNum(imu?.rollDeg ?? imu?.roll ?? robotImu?.roll_deg ?? robotImu?.roll) ?? 0
    : 0;
  const pitchDeg = connected
    ? finiteNum(imu?.pitchDeg ?? imu?.pitch ?? robotImu?.pitch_deg ?? robotImu?.pitch) ?? 0
    : 0;

  let imuGyroDps = connected
    ? finiteNum(imu?.rotationDps ?? robotImu?.rotation_dps ?? robotImu?.gyro_dps)
    : 0;
  if (imuGyroDps === null && connected && robotImu) {
    const gx = finiteNum(robotImu.gx ?? robotImu.gyro_x);
    const gy = finiteNum(robotImu.gy ?? robotImu.gyro_y);
    const gz = finiteNum(robotImu.gz ?? robotImu.gyro_z);
    imuGyroDps = gx !== null && gy !== null && gz !== null ? Math.hypot(gx, gy, gz) : 0;
  }

  const stallFlag = connected && Boolean(
    st?.servoFault || st?.outputFault || st?.stalled || robotStatus?.output_fault,
  );

  const powerMonitorReady = Boolean(
    st?.powerMonitorReady ?? power?.power_monitor_ready ?? robotStatus?.power_monitor_ready,
  );
  const rawVbat = finiteNum(st?.batteryVoltage ?? power?.vbat ?? robotStatus?.vbat);
  let batteryNorm = 0;
  let batteryLowFlag = 0;
  if (connected) {
    if (powerMonitorReady && rawVbat !== null && rawVbat > 0) {
      batteryNorm = clamp01((rawVbat - 6.4) / 2.0);
      batteryLowFlag = rawVbat < 6.8 ? 1 : 0;
    } else {
      // Plugged / simulated body default per types.ts [12]
      batteryNorm = 0.8;
      batteryLowFlag = 0;
    }
  }

  // Spatial sectors, clearance, and affordance novelty
  let currentSectorClearance: number | null = null;
  let unexploredSectorRatio = 0;
  let blockedSectorRatio = 0;
  let maxAffordanceNovelty = 0;

  if (connected && spatial && Array.isArray(spatial.sectors) && spatial.sectors.length > 0) {
    let staleCount = 0;
    let blockedCount = 0;
    const denom = Math.max(8, spatial.sectors.length);
    for (const sec of spatial.sectors) {
      if (typeof spatial.currentSector === 'number' && sec.sector === spatial.currentSector) {
        if (typeof sec.freeFloorMeters === 'number' && Number.isFinite(sec.freeFloorMeters) && sec.freeFloorMeters >= 0) {
          currentSectorClearance = sec.freeFloorMeters;
        }
      }
      if (sec.lastSeenSecAgo === null || sec.lastSeenSecAgo > 180) {
        staleCount += 1;
      }
      if (typeof sec.freeFloorMeters === 'number' && Number.isFinite(sec.freeFloorMeters) && sec.freeFloorMeters < 0.35) {
        blockedCount += 1;
      }
    }
    unexploredSectorRatio = clamp01(staleCount / denom);
    blockedSectorRatio = clamp01(blockedCount / denom);
  }

  if (connected && Array.isArray(spatialRec?.affordances)) {
    for (const rawAff of spatialRec!.affordances) {
      const aff = asObj(rawAff);
      if (!aff || aff.inspected === true) continue;
      if (isImplausibleCompanionAffordanceLabel(aff.target) || isImplausibleCompanionAffordanceLabel(aff.label)) continue;
      const nov = clamp01(finiteNum(aff.noveltyScore) ?? 0);
      if (nov > maxAffordanceNovelty) maxAffordanceNovelty = nov;
    }
  }

  const centerClearanceMeters = connected
    ? finiteNum(st?.depthClearanceMeters) ?? currentSectorClearance ?? finiteNum(locoTarget?.rangeMetres)
    : null;
  const centerClearanceNorm = centerClearanceMeters !== null && centerClearanceMeters >= 0
    ? clamp01(centerClearanceMeters / 4.0)
    : 0;

  const secondsStationary = connected ? finiteNum(spatial?.secondsStationary ?? st?.secondsStationary) : null;
  const secondsStationaryLog = secondsStationary !== null && secondsStationary >= 0
    ? clamp01(Math.log1p(secondsStationary) / Math.log1p(1800))
    : 0;

  const voiceActive = Boolean(
    st?.voiceActive === true
    || st?.micVadActive === true
    || robotStatus?.voice_active === true,
  );

  const speakingAloud = params.speakingAloudOverride !== undefined
    ? params.speakingAloudOverride
    : Boolean(
        st?.speaking === true
        || st?.ttsSpeaking === true
        || robotStatus?.speaking === true
        || detectActiveTtsSpeaking(params.username, params.nowMs),
      );

  // Queue & compute load metrics
  const activeQueue = params.queueItems.filter(
    t => t.state === 'queued' || t.state === 'leased' || t.state === 'waiting',
  );
  const queuedCount = activeQueue.filter(t => t.state === 'queued').length;
  const leasedTasks = activeQueue.filter(t => t.state === 'leased');

  const llm08bBusy = Boolean(
    st?.llm08bBusy === true
    || leasedTasks.some(t => {
      const h = (t.handler || '').toLowerCase();
      const tier = String(t.metadata?.modelTier ?? '').toLowerCase();
      return h.includes('reflex') || h.includes('fast-body') || tier === '0.8b' || tier === 'lightweight';
    }),
  );

  const llm9bBusy = Boolean(
    st?.llm9bBusy === true
    || leasedTasks.some(t => {
      if (t.resource && t.resource !== 'local-llm') return false;
      const h = (t.handler || '').toLowerCase();
      if (h.includes('reflex') || h.includes('fast-body')) return false;
      return t.resource === 'local-llm' || Boolean(t.input?.usesLLM);
    }),
  );

  const activeEmbodiedExec = Boolean(
    params.currentTask !== null
    || activeQueue.some(t =>
      t.username === params.username
      && (t.type === 'environment_observation'
        || t.type === 'environment_command'
        || t.input?.agentId === 'robot-autonomy-executor'
        || t.metadata?.selectedAgent === 'robot-autonomy-executor'),
    ),
  );

  const activeBgAgentCount = activeQueue.filter(t =>
    t.username === params.username
    && t.source === 'autonomy'
    && t.input?.agentId !== 'robot-autonomy-executor'
    && t.metadata?.selectedAgent !== 'robot-autonomy-executor',
  ).length;

  let lastLatencySec: number | null = null;
  let recentFailureCount = 0;
  let latestEscalationMs: number | null = params.lastEscalationAtMs ?? null;

  for (const item of params.activity) {
    const createdMs = parseTsMs(item.createdAt);
    const admitCompletedMs = parseTsMs(item.completedAt);
    const execs = Array.isArray((item.result as any)?.executions) ? (item.result as any).executions : [];
    let durableEndMs: number | null = parseTsMs((item.result as any)?.updatedAt);
    for (const ex of execs) {
      const exUpd = parseTsMs(ex?.updatedAt);
      if (exUpd !== null && (durableEndMs === null || exUpd > durableEndMs)) durableEndMs = exUpd;
      if (Array.isArray(ex?.results)) {
        for (const r of ex.results) {
          const rMs = parseTsMs(r?.receivedAt);
          if (rMs !== null && (durableEndMs === null || rMs > durableEndMs)) durableEndMs = rMs;
        }
      }
    }
    const effectiveEndMs = durableEndMs !== null && (admitCompletedMs === null || durableEndMs > admitCompletedMs)
      ? durableEndMs
      : admitCompletedMs;
    const itemMs = effectiveEndMs ?? createdMs;
    if (itemMs !== null && (latestEscalationMs === null || itemMs > latestEscalationMs)) {
      latestEscalationMs = itemMs;
    }
    if (item.state === 'failed') {
      if (itemMs !== null && params.nowMs - itemMs <= 600_000) {
        recentFailureCount += 1;
      }
      continue;
    }
    if (item.state === 'cancelled') continue;
    if (lastLatencySec === null && createdMs !== null && admitCompletedMs !== null && admitCompletedMs >= createdMs) {
      if (params.nowMs - (effectiveEndMs ?? admitCompletedMs) <= 120_000) {
        lastLatencySec = (admitCompletedMs - createdMs) / 1000;
      }
    }
  }

  const effectiveSecSinceHuman = params.secSinceHumanSpeech
    ?? finiteNum(spatial?.secondsSinceHumanActivity);
  const secSinceHumanLog = effectiveSecSinceHuman !== null && effectiveSecSinceHuman >= 0
    ? clamp01(Math.log1p(effectiveSecSinceHuman) / Math.log1p(3600))
    : 1.0;

  const secSinceEscalationLog = latestEscalationMs !== null && latestEscalationMs <= params.nowMs
    ? clamp01(Math.log1p((params.nowMs - latestEscalationMs) / 1000) / Math.log1p(1800))
    : 1.0;

  const safeDt = clamp(params.dtSeconds, 0, 60);

  scalars[0] = connected ? 1 : 0;
  scalars[1] = cameraReady ? 1 : 0;
  scalars[2] = motionAvailable ? 1 : 0;
  scalars[3] = activeWalk ? 1 : 0;
  scalars[4] = activeTurn ? 1 : 0;
  scalars[5] = activeFreestyle ? 1 : 0;
  scalars[6] = forwardSpeedNorm;
  scalars[7] = turnRateNorm;
  scalars[8] = clamp(rollDeg / 45, -1, 1);
  scalars[9] = clamp(pitchDeg / 45, -1, 1);
  scalars[10] = clamp01(Math.abs(imuGyroDps ?? 0) / 180);
  scalars[11] = stallFlag ? 1 : 0;
  scalars[12] = batteryNorm;
  scalars[13] = batteryLowFlag;
  scalars[14] = centerClearanceNorm;
  scalars[15] = unexploredSectorRatio;
  scalars[16] = blockedSectorRatio;
  scalars[17] = maxAffordanceNovelty;
  scalars[18] = secondsStationaryLog;
  scalars[19] = voiceActive ? 1 : 0;
  scalars[20] = params.openUserRequest ? 1 : 0;
  scalars[21] = speakingAloud ? 1 : 0;
  scalars[22] = llm08bBusy ? 1 : 0;
  scalars[23] = llm9bBusy ? 1 : 0;
  scalars[24] = activeEmbodiedExec ? 1 : 0;
  scalars[25] = clamp01(activeBgAgentCount / 4);
  scalars[26] = clamp01(queuedCount / 8);
  scalars[27] = lastLatencySec !== null ? clamp01(lastLatencySec / 30) : 0;
  scalars[28] = clamp01(recentFailureCount / 3);
  scalars[29] = clamp01(safeDt / 2.0);
  scalars[30] = secSinceHumanLog;
  scalars[31] = secSinceEscalationLog;

  return {
    sessionId: params.sessionId,
    connected,
    moving: genericMoving,
    walking: activeWalk,
    turning: activeTurn,
    speakingAloud,
    voiceActive,
    openUserRequest: params.openUserRequest,
    llm9bBusy,
    llm08bBusy,
    dtSeconds: safeDt,
    scalars,
  };
}

export function assemblePersonaAffectToken(params: {
  username: string;
  persona: PersonaCore | null;
  activeFacet: string;
  foregroundMind: ForegroundMindState;
  mode: AutonomyMode;
  sleepConfig: SleepConfig | null;
  quietHoursActive: boolean;
  hasParkedObjective: boolean;
  ownerPresent: boolean;
  bodyConnected: boolean;
  nowMs: number;
  timeZone: string;
  triggerEmbeddingWarm: boolean;
}): PersonaAffectToken {
  const personaName = params.persona?.identity?.name?.trim() || 'MetaHuman';
  const role = params.persona?.identity?.role?.trim() || 'Companion';
  const tones = Array.isArray(params.persona?.personality?.communicationStyle?.tone)
    ? params.persona!.personality.communicationStyle!.tone.slice(0, 4).join(', ')
    : '';
  const personaSummary = compactText(
    `${personaName} (${role}; facet: ${params.activeFacet}${tones ? `; tone: ${tones}` : ''})`,
    220,
  );

  const affect = params.foregroundMind.affect;
  const fracHour = resolveLocalFractionalHour(params.nowMs, params.timeZone);
  const hourRad = (2 * Math.PI * fracHour) / 24;

  let sleepWindowActive = false;
  if (params.username && params.username !== 'anonymous') {
    try {
      if (isSleepRuntimeActive()) {
        sleepWindowActive = true;
      } else if (params.sleepConfig?.enabled && params.sleepConfig.window) {
        sleepWindowActive = isWithinSleepWindow(params.sleepConfig.window, params.timeZone, new Date(params.nowMs));
      }
    } catch {
      sleepWindowActive = false;
    }
  }

  const quietHoursActive = params.quietHoursActive;

  const dreamMs = params.foregroundMind.recentOvernightDream
    ? parseTsMs(params.foregroundMind.recentOvernightDream.recordedAt)
    : null;
  const daydreamMs = params.foregroundMind.recentDaydream
    ? parseTsMs(params.foregroundMind.recentDaydream.recordedAt)
    : null;
  const hasDreamResidue = Boolean(
    (dreamMs !== null && params.nowMs - dreamMs <= OVERNIGHT_DREAM_RESIDUE_MS)
    || (daydreamMs !== null && params.nowMs - daydreamMs <= DAYDREAM_RESIDUE_MS),
  );

  const scalars = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
  scalars[0] = clamp(affect.valence, -1, 1);
  scalars[1] = clamp01(affect.arousal);
  scalars[2] = clamp01(affect.socialWarmth);
  scalars[3] = clamp01(affect.curiosityDrive);
  scalars[4] = clamp01(affect.restlessness);
  scalars[5] = clamp01(affect.cognitiveLoad);
  scalars[6] = Math.sin(hourRad);
  scalars[7] = Math.cos(hourRad);
  scalars[8] = sleepWindowActive ? 1 : 0;
  scalars[9] = quietHoursActive ? 1 : 0;
  scalars[10] = params.mode === 'semi' ? 1 : 0;
  scalars[11] = params.mode === 'full' ? 1 : 0;
  scalars[12] = params.hasParkedObjective ? 1 : 0;
  scalars[13] = hasDreamResidue ? 1 : 0;
  scalars[14] = params.ownerPresent ? 1 : 0;
  scalars[15] = params.bodyConnected ? 1 : 0;

  const semanticEmbedding = getSemanticEmbeddingSync(personaSummary, {
    username: params.username,
    triggerWarm: params.triggerEmbeddingWarm,
  });

  return {
    personaName,
    activeFacet: params.activeFacet,
    personaSummary,
    affect: { ...affect },
    semanticEmbedding,
    scalars,
  };
}

