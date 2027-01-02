import { getUserContext } from '../../storage/context.js';
import { getEnvironmentPerception } from '../../environment-interface/store.js';
import {
  compactSpatialCuriosity,
  type EmbodiedToolDispatchState,
  type EmbodiedToolLoopState,
  type EmbodiedTurnOrigin,
} from '../../environment-interface/tool-loop.js';
import { applyInspectedTracksToSpatialCuriosity } from '../../environment-interface/perception.js';
import type { EnvironmentObservation } from '../../environment-interface/types.js';
import { getUserByUsername, listUsers } from '../../auth/users.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export type EmbodiedLoopStateWithObstructions = EmbodiedToolLoopState & {
  obstructedSectors?: number[];
  walkOdometryDropCount?: number;
  consecutiveLocomotionStalls?: number;
};

export type EmbodiedDispatchStateWithObstructions = Omit<
  EmbodiedToolDispatchState,
  'escalateToLoop' | 'oneShotMode' | 'oneShotTaskDecision' | 'oneShotActionSummary'
> & {
  obstructedSectors?: number[];
  walkOdometryDropCount?: number;
  consecutiveLocomotionStalls?: number;
};

export function normalizeSectorList(sectors: readonly number[] | undefined): number[] {
  if (!Array.isArray(sectors) || sectors.length === 0) return [];
  const out = new Set<number>();
  for (const s of sectors) {
    if (typeof s === 'number' && Number.isInteger(s) && s >= 0 && s <= 7) {
      out.add(s);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function extractSectorNumber(entry: unknown): number | null {
  if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 7) return entry;
  if (isRecord(entry) && typeof entry.sector === 'number' && Number.isInteger(entry.sector) && entry.sector >= 0 && entry.sector <= 7) {
    return entry.sector;
  }
  return null;
}

export function sectorFromHeadingDeg(deg: number): number {
  const normalized = ((deg % 360) + 360) % 360;
  return Math.round(normalized / 45) % 8;
}

/**
 * Pure helper projecting loop-tracked obstructed sectors onto raw or compact
 * SpatialCuriosity snapshots and ordering `unvisited_turns` away from blocked
 * adjacent turn arcs.
 */
export function applyObstructedSectorsToSpatialCuriosity(
  spatialCuriosity: unknown,
  obstructedSectors: readonly number[],
  stalledTurnSign?: 'left' | 'right',
): unknown {
  if (!isRecord(spatialCuriosity)) return spatialCuriosity;
  const normalizedObstructed = normalizeSectorList(obstructedSectors);
  const existingBlockedNums = Array.isArray(spatialCuriosity.blocked)
    ? normalizeSectorList(spatialCuriosity.blocked as number[])
    : [];
  const existingBlockedSectorNums = Array.isArray(spatialCuriosity.blockedSectors)
    ? normalizeSectorList(
        spatialCuriosity.blockedSectors
          .map(extractSectorNumber)
          .filter((s): s is number => s !== null),
      )
    : [];
  const allBlockedSet = new Set<number>([...existingBlockedNums, ...existingBlockedSectorNums, ...normalizedObstructed]);
  if (allBlockedSet.size === 0 && !stalledTurnSign) return spatialCuriosity;

  const obstructedSet = new Set<number>(normalizedObstructed);
  const next: Record<string, unknown> = { ...spatialCuriosity };

  if (Array.isArray(spatialCuriosity.sectors) && obstructedSet.size > 0) {
    const seen = new Set<number>();
    const updatedSectors = spatialCuriosity.sectors.map(entry => {
      if (!isRecord(entry)) return entry;
      const sec = extractSectorNumber(entry.sector);
      if (sec === null) return entry;
      seen.add(sec);
      if (!obstructedSet.has(sec)) return entry;
      const prevFloor = typeof entry.freeFloorMeters === 'number' && Number.isFinite(entry.freeFloorMeters)
        ? entry.freeFloorMeters
        : 0.25;
      return { ...entry, freeFloorMeters: Math.min(prevFloor, 0.25) };
    });
    for (const sec of normalizedObstructed) {
      if (!seen.has(sec)) updatedSectors.push({ sector: sec, freeFloorMeters: 0.25 });
    }
    next.sectors = updatedSectors;
  }

  if (obstructedSet.size > 0) {
    if (Array.isArray(spatialCuriosity.blockedSectors)) {
      const usesObjectEntries = spatialCuriosity.blockedSectors.some(entry => isRecord(entry))
        || (Array.isArray(spatialCuriosity.openSectors) && spatialCuriosity.openSectors.some(entry => isRecord(entry)));
      const mergedBlocked = [...allBlockedSet].sort((a, b) => a - b);
      if (usesObjectEntries) {
        const bySector = new Map<number, Record<string, unknown>>();
        for (const entry of spatialCuriosity.blockedSectors) {
          if (isRecord(entry)) {
            const sec = extractSectorNumber(entry.sector);
            if (sec !== null) bySector.set(sec, entry);
          }
        }
        next.blockedSectors = mergedBlocked.map(sec => {
          const prev = bySector.get(sec);
          const prevFloor = typeof prev?.freeFloorMeters === 'number' && Number.isFinite(prev.freeFloorMeters)
            ? prev.freeFloorMeters
            : 0.25;
          return { ...(prev ?? {}), sector: sec, freeFloorMeters: Math.min(prevFloor, 0.25) };
        });
      } else {
        next.blockedSectors = mergedBlocked;
      }
    }
    if (Array.isArray(spatialCuriosity.openSectors)) {
      next.openSectors = spatialCuriosity.openSectors.filter(entry => {
        const sec = extractSectorNumber(entry);
        return sec === null || !obstructedSet.has(sec);
      });
    }
    next.blocked = [...allBlockedSet].sort((a, b) => a - b);
    if (Array.isArray(spatialCuriosity.open)) {
      next.open = spatialCuriosity.open.filter(entry => {
        const sec = extractSectorNumber(entry);
        return sec === null || !obstructedSet.has(sec);
      });
    }
  }

  if (Array.isArray(spatialCuriosity.unvisited_turns) && spatialCuriosity.unvisited_turns.length > 1) {
    const currentSector = typeof spatialCuriosity.sector === 'number' && Number.isInteger(spatialCuriosity.sector)
      ? ((spatialCuriosity.sector % 8) + 8) % 8
      : (typeof spatialCuriosity.currentSector === 'number' && Number.isInteger(spatialCuriosity.currentSector)
        ? ((spatialCuriosity.currentSector % 8) + 8) % 8
        : null);
    if (currentSector !== null) {
      const turnPenalty = (entry: unknown): number => {
        if (!isRecord(entry) || typeof entry.turn_deg !== 'number' || !Number.isFinite(entry.turn_deg)) return 0;
        const turnDeg = entry.turn_deg;
        const adjacentSector = turnDeg > 0 ? (currentSector + 1) % 8 : turnDeg < 0 ? (currentSector + 7) % 8 : currentSector;
        const entersBlockedAdjacent = (turnDeg !== 0 && allBlockedSet.has(adjacentSector))
          || (stalledTurnSign === 'left' && turnDeg > 0)
          || (stalledTurnSign === 'right' && turnDeg < 0);
        if (entersBlockedAdjacent) return 2;
        const targetSector = extractSectorNumber(entry.sector);
        if (targetSector !== null && allBlockedSet.has(targetSector)) return 1;
        return 0;
      };
      next.unvisited_turns = [...spatialCuriosity.unvisited_turns].sort((a, b) => turnPenalty(a) - turnPenalty(b));
    }
  }

  return next;
}

export function projectSpatialCuriosityWithLoopState(
  rawSpatialCuriosity: unknown,
  inspectedTrackIds?: readonly string[],
  obstructedSectors?: readonly number[],
  stalledTurnSign?: 'left' | 'right',
): Record<string, unknown> | undefined {
  const withInspected = inspectedTrackIds && inspectedTrackIds.length > 0
    ? applyInspectedTracksToSpatialCuriosity(rawSpatialCuriosity, inspectedTrackIds)
    : rawSpatialCuriosity;
  const withObstructed = obstructedSectors && obstructedSectors.length > 0
    ? applyObstructedSectorsToSpatialCuriosity(withInspected, obstructedSectors, stalledTurnSign)
    : withInspected;
  const compacted = compactSpatialCuriosity(withObstructed);
  if (!compacted) return undefined;
  return applyObstructedSectorsToSpatialCuriosity(compacted, obstructedSectors ?? [], stalledTurnSign) as Record<string, unknown>;
}

const OWNER_ONLY_BACKGROUND_AGENT_IDS = new Set([
  'profile-sync',
  'curator',
  'sleep',
  'sleep-workflow',
  'workflow.sleep',
]);

export function isOwnerOnlyBackgroundAgent(agentId: string, risk?: string): boolean {
  if (risk && risk !== 'standard') return true;
  if (OWNER_ONLY_BACKGROUND_AGENT_IDS.has(agentId)) return true;
  if (agentId.startsWith('environment-training-')) return true;
  return false;
}

export function authorizeDelegation(
  username: string,
  options: { requireOwner: boolean; actionLabel: string },
): { authorized: true } | { authorized: false; error: string } {
  const normalized = username.trim();
  const normalizedLower = normalized.toLowerCase();
  const alsUser = getUserContext();
  const alsActive = Boolean(alsUser && alsUser.username && alsUser.username.toLowerCase() !== 'anonymous');
  const registeredUser = normalized ? getUserByUsername(normalized) : null;

  if (!normalized || normalizedLower === 'guest' || normalizedLower === 'anonymous') {
    return {
      authorized: false,
      error: options.requireOwner
        ? `${options.actionLabel} requires owner role`
        : `${options.actionLabel} requires an authenticated non-guest user`,
    };
  }
  if (alsActive && alsUser!.username !== normalized) {
    return {
      authorized: false,
      error: `${options.actionLabel} cannot cross authenticated user boundaries`,
    };
  }
  const isGuest = registeredUser?.role === 'guest'
    || (alsActive && (alsUser!.role === 'guest' || alsUser!.username.toLowerCase() === 'guest'));
  if (isGuest) {
    return {
      authorized: false,
      error: options.requireOwner
        ? `${options.actionLabel} requires owner role`
        : `${options.actionLabel} requires an authenticated non-guest user`,
    };
  }
  if (!options.requireOwner) {
    return { authorized: true };
  }
  const ownerAuthorized = (
    (!alsActive || alsUser!.role === 'owner')
    && (registeredUser
      ? registeredUser.role === 'owner'
      : (listUsers().length === 0 && alsActive && alsUser!.username === normalized && alsUser!.role === 'owner'))
  );
  if (!ownerAuthorized) {
    return { authorized: false, error: `${options.actionLabel} requires owner role` };
  }
  return { authorized: true };
}

export function instructionExplicitlyRequestsServoRelease(
  origin: EmbodiedTurnOrigin,
  instruction: string,
): boolean {
  if (origin !== 'human') return false;
  const trimmed = typeof instruction === 'string' ? instruction.trim() : '';
  if (!trimmed) return false;
  return /\b(?:relax|release|limp|disarm|unlock|power\s*(?:off|down)|turn\s*off|shut\s*off|disable|cut|free)\b[\s\S]{0,40}\b(?:servos?|motors?|joints?|actuators?|pwm|outputs?|legs?)\b/i.test(trimmed)
    || /\b(?:servos?|motors?|joints?|actuators?|pwm)\b[\s\S]{0,30}\b(?:off|limp|relaxed|released|free|unlocked|disarmed)\b/i.test(trimmed)
    || /\bgo\s+limp\b/i.test(trimmed);
}

const INDOOR_COCO_TOKEN_ALIASES: Record<string, string> = {
  mug: 'cup',
  sofa: 'couch',
  tv: 'tvmonitor',
  television: 'tvmonitor',
  monitor: 'tvmonitor',
  phone: 'cell phone',
  cellphone: 'cell phone',
  smartphone: 'cell phone',
  plant: 'potted plant',
  houseplant: 'potted plant',
  table: 'dining table',
  desk: 'dining table',
};

function tokenizeDetectionText(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function containsTokenSequence(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function findMatchingPerceptionObject(
  objects: NonNullable<ReturnType<typeof getEnvironmentPerception>>['objects'] | undefined,
  target: string,
) {
  if (!Array.isArray(objects) || objects.length === 0) return undefined;
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const lowerTarget = trimmed.toLowerCase();

  const exactMatches = objects.filter(obj =>
    obj.trackId === trimmed
    || obj.label.toLowerCase() === lowerTarget
    || (obj.identity && 'name' in obj.identity && typeof obj.identity.name === 'string' && obj.identity.name.toLowerCase() === lowerTarget),
  );
  if (exactMatches.length > 0) {
    const withBox = exactMatches.filter(obj => Boolean(obj.box));
    const pool = withBox.length > 0 ? withBox : exactMatches;
    return pool.reduce((best, candidate) => ((candidate.score ?? -Infinity) > (best.score ?? -Infinity) ? candidate : best));
  }

  const rawTargetTokens = tokenizeDetectionText(trimmed);
  if (rawTargetTokens.length === 0) return undefined;
  const normalizedTargetTokens = rawTargetTokens.flatMap(token => {
    const alias = INDOOR_COCO_TOKEN_ALIASES[token];
    return alias ? tokenizeDetectionText(alias) : [token];
  });

  const tokenMatches = objects.filter(obj => {
    if (!obj.box) return false;
    const labelLower = obj.label.trim().toLowerCase();
    if (!labelLower) return false;
    const rawLabelTokens = tokenizeDetectionText(labelLower);
    const aliasLabel = INDOOR_COCO_TOKEN_ALIASES[labelLower];
    const normalizedLabelTokens = aliasLabel ? tokenizeDetectionText(aliasLabel) : rawLabelTokens;
    return containsTokenSequence(rawTargetTokens, rawLabelTokens)
      || containsTokenSequence(normalizedTargetTokens, normalizedLabelTokens);
  });
  if (tokenMatches.length === 0) return undefined;
  return tokenMatches.reduce((best, candidate) => ((candidate.score ?? -Infinity) > (best.score ?? -Infinity) ? candidate : best));
}

export function normalizeMoveSpeedPercent(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  const pct = raw <= 2.0 ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(10, Math.min(200, pct));
}

export function resolveCurrentHeadingSectorForMove(
  observation: EnvironmentObservation | null,
): number | null {
  const obsState = isRecord(observation?.state) ? observation!.state : {};
  const sc = isRecord(obsState.spatialCuriosity) ? obsState.spatialCuriosity : null;
  if (typeof sc?.currentSector === 'number' && Number.isInteger(sc.currentSector) && sc.currentSector >= 0 && sc.currentSector <= 7) {
    return sc.currentSector;
  }
  if (typeof sc?.sector === 'number' && Number.isInteger(sc.sector) && sc.sector >= 0 && sc.sector <= 7) {
    return sc.sector;
  }
  const meas = isRecord(obsState.locomotionMeasurement) ? obsState.locomotionMeasurement : null;
  const yaw = isRecord(meas?.yaw) ? meas.yaw : null;
  const robotStatus = isRecord(obsState.robotStatus) ? obsState.robotStatus : null;
  const imu = isRecord(robotStatus?.imu) ? robotStatus.imu : null;
  const deg = typeof yaw?.degrees === 'number' && Number.isFinite(yaw.degrees)
    ? yaw.degrees
    : (typeof imu?.yaw_deg === 'number' && Number.isFinite(imu.yaw_deg) ? imu.yaw_deg : undefined);
  return deg === undefined ? null : sectorFromHeadingDeg(deg);
}

export function isSectorMarkedBlockedInObservation(
  observation: EnvironmentObservation | null,
  sector: number,
  loopObstructedSectors?: readonly number[],
): boolean {
  if (Array.isArray(loopObstructedSectors) && loopObstructedSectors.includes(sector)) return true;
  const obsState = isRecord(observation?.state) ? observation!.state : {};
  const sc = isRecord(obsState.spatialCuriosity) ? obsState.spatialCuriosity : null;
  if (!sc) return false;
  if (Array.isArray(sc.blocked) && sc.blocked.includes(sector)) return true;
  if (Array.isArray(sc.blockedSectors)) {
    return sc.blockedSectors.some(entry => entry === sector || (isRecord(entry) && entry.sector === sector));
  }
  return false;
}

const SPEECH_OR_EXPRESSION_ONLY_TOOLS = new Set([
  'speak_aloud',
  'control_posture_or_expression',
  'complete_or_park_objective',
]);

function extractBodyEventKind(rawBodyEvent: unknown): string {
  if (!isRecord(rawBodyEvent)) return '';
  const data = isRecord(rawBodyEvent.data) ? rawBodyEvent.data : null;
  const kind = (typeof rawBodyEvent.kind === 'string' && rawBodyEvent.kind.trim())
    || (typeof data?.kind === 'string' && data.kind.trim())
    || '';
  return kind.toLowerCase();
}

/**
 * Purposeful Reasoning Step-1 contract:
 * - All human turns (microphone, typed web chat, or `composeTarget: "inner"`) ALWAYS
 *   enter Step 1 with `enableThinking: false`, regardless of any open/parked objective
 *   left over in `ExecutionStore` or `ForegroundMind` from an earlier turn.
 * - `origin: "autonomy"` turns enter Step 1 with `enableThinking: true`.
 * - `origin: "body_event"` turns enter Step 1 with `enableThinking: false` when idle
 *   (including startup `wake` and idle `rapid_movement`), enabling `enableThinking: true`
 *   only for emergency physical disruptions (`tipped`, `servo_stall`) or recovery from an
 *   active goal interrupted by a physical body event.
 */
export function resolveInitialToolLoopEnableThinking(params: {
  origin: EmbodiedTurnOrigin;
  bodyEvent?: unknown;
  activeObjective?: unknown;
  robotOperatorContext?: unknown;
  companionContext?: Record<string, unknown> | null;
}): boolean {
  if (params.origin === 'human') return false;
  if (params.origin === 'autonomy') return true;

  const kind = extractBodyEventKind(params.bodyEvent);
  if (kind === 'tipped' || kind === 'servo_stall') return true;
  if (kind === 'wake') return false;
  if (isRecord(params.activeObjective)) return true;

  const opCtx = isRecord(params.robotOperatorContext) ? params.robotOperatorContext : null;
  if (isRecord(opCtx?.resumedObjective)) return true;

  const fg = isRecord(params.companionContext?.foreground_mind)
    ? params.companionContext!.foreground_mind
    : null;
  const parked = isRecord(fg?.parkedObjective) ? fg!.parkedObjective : null;
  const parkedReason = typeof parked?.reason === 'string' ? parked.reason.trim() : '';
  return Boolean(parkedReason && /^interrupted\b/i.test(parkedReason));
}

/**
 * Purposeful Reasoning Step-2+ continuation contract:
 * - If a new human goal-replacement message superseded the loop mid-flight, the new
 *   human request enters its initial evaluation with `enableThinking: false`.
 * - `origin: "autonomy"` multi-step goal deliberation continues with `enableThinking: true`.
 * - On `origin: "human"` and `origin: "body_event"` turns, Step 2+ stays `enableThinking: false`
 *   whenever the completed step only called `speak_aloud` and/or `control_posture_or_expression`
 *   (even if an older objective summary exists in state), enabling `enableThinking: true`
 *   only when evaluating deliberative tool receipts (`sense_environment`, `move_body`,
 *   `delegate_*`), subconscious mid-task steering on a non-speech-only step, or an
 *   emergency mid-step physical disruption (`tipped`, `servo_stall`).
 */
export function resolveStepContinuationEnableThinking(params: {
  origin: EmbodiedTurnOrigin;
  pendingItems: ReadonlyArray<{ toolName?: string }>;
  lastToolCalls?: ReadonlyArray<{ function?: { name?: string } }>;
  liveBodyEventNotices?: ReadonlyArray<{ kind?: string }>;
  subconsciousSteerCount?: number;
  hasActiveMultiStepObjective?: boolean;
  goalReplacedByHuman?: boolean;
}): boolean {
  if (params.goalReplacedByHuman === true) return false;

  const hadEmergencyLiveBodyEvent = (params.liveBodyEventNotices ?? []).some(notice => {
    const kind = typeof notice?.kind === 'string' ? notice.kind.trim().toLowerCase() : '';
    return kind === 'tipped' || kind === 'servo_stall';
  });
  if (hadEmergencyLiveBodyEvent) return true;

  const executedToolNames = new Set<string>();
  for (const item of params.pendingItems) {
    if (typeof item?.toolName === 'string' && item.toolName.trim()) {
      executedToolNames.add(item.toolName.trim());
    }
  }
  for (const call of params.lastToolCalls ?? []) {
    const name = call?.function?.name;
    if (typeof name === 'string' && name.trim()) {
      executedToolNames.add(name.trim());
    }
  }

  const invokedDeliberativeTool = [...executedToolNames].some(
    name => !SPEECH_OR_EXPRESSION_ONLY_TOOLS.has(name),
  );
  if (invokedDeliberativeTool) return true;

  const speechOrExpressionOnlyStep = executedToolNames.size > 0
    && [...executedToolNames].every(name => SPEECH_OR_EXPRESSION_ONLY_TOOLS.has(name));
  if (speechOrExpressionOnlyStep) {
    return params.origin === 'autonomy';
  }

  return params.origin === 'autonomy'
    || (params.subconsciousSteerCount ?? 0) > 0
    || params.hasActiveMultiStepObjective === true;
}

const FORBIDDEN_DIAG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Extracts active OBD-II warning lamps, DTC details, and live servo fault facts
 * for on-demand `sense_environment` inspection. Returns `undefined` when healthy
 * so zero extra tokens are emitted on healthy robots.
 */
export function extractDetailedRobotDiagnostics(
  observation: EnvironmentObservation | null | undefined,
): Record<string, unknown> | undefined {
  if (!observation || !isRecord(observation.state)) return undefined;
  const state = observation.state;
  const body = isRecord(state.body) ? state.body : null;
  const robotId = typeof body?.robotId === 'string' ? body.robotId.trim() : '';
  const gateway = isRecord(state.gateway) ? state.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selectedRobot = robotId && !FORBIDDEN_DIAG_KEYS.has(robotId) && robots && Object.hasOwn(robots, robotId) && isRecord(robots[robotId])
    ? robots[robotId]
    : null;
  const summary = isRecord(selectedRobot?.obd2_summary) ? selectedRobot.obd2_summary : null;
  const status = isRecord(selectedRobot?.status)
    ? selectedRobot.status
    : (isRecord(state.robotStatus) ? state.robotStatus : null);

  const lamps = Array.isArray(summary?.lamps)
    ? summary.lamps
        .filter(isRecord)
        .slice(0, 5)
        .map(entry => ({
          ...(typeof entry.key === 'string' ? { key: entry.key.slice(0, 32) } : {}),
          ...(typeof entry.label === 'string' ? { label: entry.label.slice(0, 48) } : {}),
          level: entry.level === 'red' ? 'red' : 'amber',
        }))
    : [];
  const codes = Array.isArray(summary?.codes)
    ? summary.codes
        .filter(isRecord)
        .slice(0, 12)
        .map(entry => ({
          ...(typeof entry.code === 'string' ? { code: entry.code.slice(0, 16) } : {}),
          ...(typeof entry.lamp === 'string' ? { lamp: entry.lamp.slice(0, 32) } : {}),
          severity: entry.severity === 'red' ? 'red' : 'amber',
          ...(typeof entry.title === 'string' ? { title: entry.title.slice(0, 160) } : {}),
          ...(typeof entry.joint_id === 'number' && Number.isInteger(entry.joint_id) ? { joint_id: entry.joint_id } : {}),
        }))
    : [];

  const stalledJoints = Array.isArray(status?.stalled_joints)
    ? status.stalled_joints.filter((j): j is number => typeof j === 'number' && Number.isInteger(j)).slice(0, 12)
    : [];
  const thermalMask = typeof status?.thermal_cutoff_mask === 'number' && Number.isFinite(status.thermal_cutoff_mask) && status.thermal_cutoff_mask > 0
    ? status.thermal_cutoff_mask
    : 0;
  const outputFault = status?.output_fault === true;
  const servoFaultCode = typeof status?.servo_fault_code === 'number' && Number.isInteger(status.servo_fault_code) && status.servo_fault_code > 0
    ? status.servo_fault_code
    : 0;
  const servoFaultJointId = typeof status?.servo_fault_joint_id === 'number' && Number.isInteger(status.servo_fault_joint_id)
    ? status.servo_fault_joint_id
    : undefined;

  const hasGatewayObdKey = Boolean(selectedRobot && Object.hasOwn(selectedRobot, 'obd2_summary'));
  const hasRawHardwareFault = outputFault || thermalMask > 0 || servoFaultCode > 0 || (!hasGatewayObdKey && stalledJoints.length > 0);
  if (!lamps.length && !codes.length && !hasRawHardwareFault) {
    return undefined;
  }

  const mil = summary?.mil === 'red' || outputFault || thermalMask > 0
    ? 'red'
    : 'amber';
  return {
    mil,
    active_count: typeof summary?.active_count === 'number' ? summary.active_count : codes.length,
    ...(lamps.length ? { lamps } : {}),
    ...(codes.length ? { codes } : {}),
    ...(outputFault ? { output_fault: true } : {}),
    ...(stalledJoints.length && (codes.length > 0 || !hasGatewayObdKey) ? { stalled_joints: stalledJoints } : {}),
    ...(thermalMask > 0 ? { thermal_cutoff_mask: thermalMask } : {}),
    ...(servoFaultCode > 0 ? {
      servo_fault_code: servoFaultCode,
      ...(servoFaultJointId !== undefined ? { servo_fault_joint_id: servoFaultJointId } : {}),
    } : {}),
  };
}
