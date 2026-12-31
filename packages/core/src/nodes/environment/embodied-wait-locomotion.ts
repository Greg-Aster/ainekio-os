import {
  getEnvironmentPerception,
  getLatestEnvironmentObservation,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  measuredRobotBatteryVoltage,
  wrapSignedYawDeg,
  type RetainedObservationEvidence,
} from '../../environment-interface/tool-loop.js';
import type {
  EnvironmentFeedback,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import { computeVisualFrameChange } from '../../environment-interface/vlm-image.js';
import { summarizeDepthSpatialClearance, type ActiveTaskState } from '../../environment-interface/active-task.js';
import { loadGraphForMode } from '../../graph/graph-streaming.js';
import { requireGraphNodeOutput } from '../../graph/graph-runtime.js';
import type { NodeExecutionContext } from '../types.js';
import {
  applyObstructedSectorsToSpatialCuriosity,
  projectSpatialCuriosityWithLoopState,
  sectorFromHeadingDeg,
  type EmbodiedDispatchStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  LOCOMOTION_STALL_OR_BLOCK_ERROR_RE,
  filterPlausiblePassiveDetections,
  isRecord,
  isSafeObjectKey,
  isWalkOdometryDropError,
  type ResolvedPendingCallResult,
} from './embodied-wait-telemetry.js';
import type { ReceiptCollector } from './embodied-wait-events.js';

export function summarizeActiveTaskDelta(
  state: ActiveTaskState,
  sessionId: string,
  motionMode?: string,
  inspectedTrackIds?: readonly string[],
  obstructedSectors?: readonly number[],
  stalledTurnSign?: 'left' | 'right',
  includeCuriosity = false,
): {
  delta: Record<string, unknown>;
  feedback?: EnvironmentFeedback;
  observation?: EnvironmentObservation;
  motionCompletedAt: string;
} {
  const obs = state.observation ?? (sessionId ? getLatestEnvironmentObservation(sessionId) ?? undefined : undefined);
  const obsState = isRecord(obs?.state) ? obs.state : {};
  const curiosity = projectSpatialCuriosityWithLoopState(
    obsState.spatialCuriosity,
    inspectedTrackIds,
    obstructedSectors,
    stalledTurnSign,
  );
  const perception = state.perception ?? (sessionId ? getEnvironmentPerception(sessionId) ?? undefined : undefined);
  const feedback = state.failure ?? state.feedback;
  const motionCompletedAt = feedback?.timestamp ?? new Date().toISOString();
  const locomotion = state.locomotion;
  const latestPos = isRecord(locomotion?.latest?.position) ? locomotion.latest.position : null;
  const initialPos = isRecord(locomotion?.initial?.position) ? locomotion.initial.position : null;
  const latestYaw = isRecord(locomotion?.latest?.yaw) ? locomotion.latest.yaw : null;
  const initialYaw = isRecord(locomotion?.initial?.yaw) ? locomotion.initial.yaw : null;
  const yawDelta = typeof latestYaw?.degrees === 'number' && typeof initialYaw?.degrees === 'number'
    ? Number((latestYaw.degrees - initialYaw.degrees).toFixed(1))
    : undefined;
  const wrappedYaw = typeof curiosity?.yaw_deg === 'number'
    ? curiosity.yaw_deg
    : (typeof latestYaw?.degrees === 'number' && Number.isFinite(latestYaw.degrees)
      ? wrapSignedYawDeg(latestYaw.degrees)
      : undefined);
  const distanceM = typeof latestPos?.xMetres === 'number' && typeof initialPos?.xMetres === 'number'
    && typeof latestPos?.yMetres === 'number' && typeof initialPos?.yMetres === 'number'
    ? Number(Math.hypot(latestPos.xMetres - initialPos.xMetres, latestPos.yMetres - initialPos.yMetres).toFixed(2))
    : undefined;
  const posForClearance = latestPos ?? (
    isRecord(obsState.locomotionMeasurement) && isRecord(obsState.locomotionMeasurement.position)
      ? obsState.locomotionMeasurement.position
      : null
  );
  const gridClearance = summarizeDepthSpatialClearance(posForClearance as any);
  const clearanceM = gridClearance
    ? Number(gridClearance.centerMetres.toFixed(2))
    : (isRecord(posForClearance?.depthSpatial) && typeof posForClearance.depthSpatial.centerMetres === 'number'
      ? Number(posForClearance.depthSpatial.centerMetres.toFixed(2))
      : undefined);
  const body = isRecord(obsState.body) ? obsState.body : {};
  const gateway = isRecord(obsState.gateway) ? obsState.gateway : {};
  const robots = isRecord(gateway.robots) ? gateway.robots : {};
  const selectedRobot = isSafeObjectKey(body.robotId) && Object.hasOwn(robots, body.robotId) && isRecord(robots[body.robotId])
    ? robots[body.robotId] as Record<string, unknown>
    : null;
  const robotStatus = isRecord(selectedRobot?.status) ? selectedRobot.status : null;
  const topRobotStatus = isRecord(obsState.robotStatus) ? obsState.robotStatus : null;
  const batteryV = measuredRobotBatteryVoltage(
    robotStatus?.vbat ?? topRobotStatus?.vbat,
    robotStatus?.power_monitor_ready ?? topRobotStatus?.power_monitor_ready,
  ) ?? undefined;
  const stallMask = isRecord(feedback?.data) && feedback.data.stall_mask !== undefined
    ? feedback.data.stall_mask
    : (isRecord(feedback?.data) && feedback.data.stallMask !== undefined ? feedback.data.stallMask : undefined);

  const perceptionFreshAfterMotion = Boolean(
    perception?.observedAt
    && Number.isFinite(Date.parse(perception.observedAt))
    && Number.isFinite(Date.parse(motionCompletedAt))
    && Date.parse(perception.observedAt) >= Date.parse(motionCompletedAt) - 50,
  );
  const suppressStalePreTurnHits = motionMode === 'relative_turn' && !perceptionFreshAfterMotion;
  const visibleHits = suppressStalePreTurnHits
    ? []
    : filterPlausiblePassiveDetections(perception?.objects).slice(0, 8).map(compactPerceptionObject);

  const status = state.failure || state.identificationError
    ? (state.failure?.type || 'failed')
    : (state.done ? 'completed' : (feedback?.type || 'incomplete'));

  const delta: Record<string, unknown> = {
    status,
    action_id: state.completedActionId ?? state.motionId ?? feedback?.actionId ?? null,
    ...(yawDelta !== undefined ? { yaw_delta_deg: yawDelta } : {}),
    ...(wrappedYaw !== undefined ? { yaw_deg: wrappedYaw } : {}),
    ...(distanceM !== undefined ? { distance_m: distanceM } : {}),
    ...(clearanceM !== undefined ? { clearance_m: clearanceM } : {}),
    ...(includeCuriosity && typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    ...(stallMask !== undefined ? { stall_mask: stallMask } : {}),
    ...(batteryV !== undefined ? { battery_v: batteryV } : {}),
    ...(perception ? { visible_hits: visibleHits } : {}),
    ...(perception?.observedAt ? { perception_observed_at: perception.observedAt, perception_fresh_after_motion: perceptionFreshAfterMotion } : {}),
    ...(includeCuriosity && curiosity ? { curiosity } : {}),
    ...(state.failure?.message ? { error: state.failure.message } : {}),
    ...(state.identificationError ? { error: state.identificationError } : {}),
    ...(feedback?.message && !state.failure?.message ? { message: feedback.message } : {}),
  };

  return { delta, feedback, observation: obs, motionCompletedAt };
}

export async function executePendingActiveTaskItems(params: {
  state: EmbodiedDispatchStateWithObstructions;
  collector: ReceiptCollector;
  resultsByCallId: Map<string, ResolvedPendingCallResult>;
  priorStepFrameId: string | null;
  lastMotionCompletedAt: string | null;
  stepProducedReferentFrameId: string | null;
  loopInspectedTrackIds: Set<string>;
  loopObstructedSectors: Set<number>;
  observedFramesById: Record<string, RetainedObservationEvidence>;
  walkOdometryDropCount: number;
  consecutiveLocomotionStalls: number;
  latestBridgeRecord: Record<string, unknown> | null;
  context: NodeExecutionContext;
}): Promise<{
  lastMotionCompletedAt: string | null;
  stepProducedReferentFrameId: string | null;
  walkOdometryDropCount: number;
  consecutiveLocomotionStalls: number;
  latestBridgeRecord: Record<string, unknown> | null;
}> {
  const {
    state, collector, resultsByCallId, priorStepFrameId,
    loopInspectedTrackIds, loopObstructedSectors, observedFramesById, context,
  } = params;
  let {
    lastMotionCompletedAt, stepProducedReferentFrameId,
    walkOdometryDropCount, consecutiveLocomotionStalls, latestBridgeRecord,
  } = params;
  const execution = context.graphExecution;
  const includeTurnCuriosity = state.origin === 'autonomy';

  for (const item of state.pendingItems) {
    if (item.kind !== 'active_task' || !item.activeTaskProgram || !item.activeTaskDecision) continue;
    if (collector.getCancelledByUser()) {
      resultsByCallId.set(item.toolCallId, {
        delta: { status: 'cancelled', reason: 'Cancelled by user' },
        status: 'cancelled',
      });
      continue;
    }
    const midLoopPark = collector.getSubconsciousPark();
    if (midLoopPark) {
      resultsByCallId.set(item.toolCallId, {
        delta: { status: 'parked', reason: midLoopPark.reason },
        status: 'parked',
      });
      continue;
    }
    if (!execution) {
      resultsByCallId.set(item.toolCallId, {
        delta: { status: 'failed', error: 'Durable execution runtime required for locomotion' },
        status: 'failed',
      });
      continue;
    }

    const latestObservation = collector.getLatestObservation();
    const preMoveFrame = [
      priorStepFrameId && typeof execution.frame === 'function' ? execution.frame(priorStepFrameId) : undefined,
      latestObservation?.visual,
      latestObservation?.visuals?.at(-1),
    ].find((f): f is EnvironmentVisualFrame => Boolean(f?.dataUrl && validEnvironmentJpegDataUrl(f.dataUrl)));

    const loaded = await loadGraphForMode('robot-active-task', context.username);
    const child = await execution.callGraph(loaded.graph, {
      ...context,
      graphExecution: undefined,
      environmentObservation: undefined,
      activeProgram: item.activeTaskProgram,
      activeTaskDecision: item.activeTaskDecision,
      activeTaskSessionId: item.sessionId || state.sessionId,
      activeTaskInitialState: undefined,
      activeTaskContinuation: undefined,
      environmentInterpretation: undefined,
      precomputedEnvironmentPlan: undefined,
      pendingInstructionTurns: undefined,
    });
    const activeState = requireGraphNodeOutput(child, 'environment_active_task_wait').state as ActiveTaskState;
    const firstStep = item.activeTaskProgram.steps[0];
    const firstGoal = firstStep?.kind === 'action' ? firstStep.action.locomotionGoal : undefined;
    const motionMode = typeof item.args.mode === 'string'
      ? item.args.mode
      : (firstGoal?.kind === 'relativeTurn'
        ? 'relative_turn'
        : firstGoal?.kind === 'distance'
          ? 'walk'
          : firstGoal?.kind === 'approach'
            ? 'approach'
            : '');
    const summary = summarizeActiveTaskDelta(
      activeState,
      item.sessionId || state.sessionId,
      motionMode || undefined,
      [...loopInspectedTrackIds],
      [...loopObstructedSectors],
      undefined,
      includeTurnCuriosity,
    );

    const stallErrorText = typeof summary.delta.error === 'string'
      ? summary.delta.error
      : (typeof summary.delta.message === 'string' ? summary.delta.message : '');
    if (item.toolName === 'move_body' && /Locomotion progress stalled/i.test(stallErrorText)) {
      const obsStateForStall = isRecord(summary.observation?.state) ? summary.observation!.state : {};
      const rawCuriosityForStall = obsStateForStall.spatialCuriosity;
      const currentSector = typeof summary.delta.sector === 'number' && Number.isInteger(summary.delta.sector) && summary.delta.sector >= 0 && summary.delta.sector <= 7
        ? summary.delta.sector
        : (isRecord(rawCuriosityForStall) && typeof rawCuriosityForStall.currentSector === 'number' && Number.isInteger(rawCuriosityForStall.currentSector) && rawCuriosityForStall.currentSector >= 0 && rawCuriosityForStall.currentSector <= 7
          ? rawCuriosityForStall.currentSector
          : (typeof summary.delta.yaw_deg === 'number' && Number.isFinite(summary.delta.yaw_deg)
            ? sectorFromHeadingDeg(summary.delta.yaw_deg)
            : (typeof activeState.locomotion?.latest?.yaw?.degrees === 'number' && Number.isFinite(activeState.locomotion.latest.yaw.degrees)
              ? sectorFromHeadingDeg(activeState.locomotion.latest.yaw.degrees)
              : null)));
      let snaggedSector: number | null = null;
      let stalledTurnDirection: 'left' | 'right' | undefined;
      if (motionMode === 'relative_turn') {
        const rawCmdDeg = firstGoal?.kind === 'relativeTurn'
          ? firstGoal.degrees
          : (item.args?.direction === 'right'
              ? -Math.abs(Number(item.args?.degrees ?? 90) || 90)
              : item.args?.direction === 'left'
                ? Math.abs(Number(item.args?.degrees ?? 90) || 90)
                : Number(item.args?.degrees ?? 0));
        stalledTurnDirection = rawCmdDeg >= 0 ? 'left' : 'right';
        summary.delta.stalled_turn_direction = stalledTurnDirection;
        if (includeTurnCuriosity) {
          const updatedCuriosity = rawCuriosityForStall
            ? projectSpatialCuriosityWithLoopState(
                rawCuriosityForStall, [...loopInspectedTrackIds], [...loopObstructedSectors], stalledTurnDirection,
              )
            : (isRecord(summary.delta.curiosity)
              ? applyObstructedSectorsToSpatialCuriosity(
                  summary.delta.curiosity, [...loopObstructedSectors], stalledTurnDirection,
                ) as Record<string, unknown>
              : undefined);
          if (updatedCuriosity) summary.delta.curiosity = updatedCuriosity;
        }
      } else if (currentSector !== null) {
        if (motionMode === 'walk') {
          const dir = typeof item.args?.direction === 'string' ? item.args.direction : 'forward';
          snaggedSector = (dir === 'back' || dir === 'backward') ? (currentSector + 4) % 8
            : dir === 'left' ? (currentSector + 2) % 8
              : dir === 'right' ? (currentSector + 6) % 8
                : currentSector;
        } else if (motionMode === 'approach') {
          snaggedSector = currentSector;
        }
      }
      if (snaggedSector !== null) {
        loopObstructedSectors.add(snaggedSector);
        const targetMoveSessionId = item.sessionId || state.sessionId;
        if (typeof execution.dispatch === 'function' && targetMoveSessionId) {
          execution.dispatch({
            kind: 'coordinator_work',
            payload: {
              type: 'generic',
              handler: 'environment.visual-read',
              resource: `environment-mark-obstructed:${targetMoveSessionId}`,
              executionScope: 'independent',
              source: 'environment',
              username: context.username,
              maxAttempts: 1,
              input: {
                sessionId: targetMoveSessionId,
                vision: { operation: 'markObstructed', sector: snaggedSector, headingDeg: snaggedSector * 45 },
              },
            },
          });
        }
        if (includeTurnCuriosity) {
          const updatedCuriosity = rawCuriosityForStall
            ? projectSpatialCuriosityWithLoopState(
                rawCuriosityForStall, [...loopInspectedTrackIds], [...loopObstructedSectors], stalledTurnDirection,
              )
            : (isRecord(summary.delta.curiosity)
              ? applyObstructedSectorsToSpatialCuriosity(
                  summary.delta.curiosity, [...loopObstructedSectors], stalledTurnDirection,
                ) as Record<string, unknown>
              : undefined);
          if (updatedCuriosity) summary.delta.curiosity = updatedCuriosity;
        }
        summary.delta.obstructed_sector = snaggedSector;
      }
    }

    if (item.toolName === 'move_body' && motionMode !== 'stop') {
      const moveStatus = String(summary.delta.status ?? '');
      const moveErrText = [summary.delta.error, summary.delta.message, summary.delta.reason]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' ');
      if (moveStatus === 'ok' || moveStatus === 'completed') {
        consecutiveLocomotionStalls = 0;
      } else if (LOCOMOTION_STALL_OR_BLOCK_ERROR_RE.test(moveErrText)) {
        consecutiveLocomotionStalls += 1;
        summary.delta.consecutive_locomotion_stalls = consecutiveLocomotionStalls;
      }
    }

    if (item.toolName === 'move_body' && motionMode === 'walk') {
      const walkStatus = String(summary.delta.status ?? '');
      const walkErrorText = [summary.delta.error, summary.delta.message, summary.delta.reason]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' ');
      if (walkStatus === 'ok' || walkStatus === 'completed') {
        walkOdometryDropCount = 0;
      } else if (isWalkOdometryDropError(walkErrorText)) {
        walkOdometryDropCount += 1;
        summary.delta.walk_odometry_drop_count = walkOdometryDropCount;
        if (walkOdometryDropCount >= 2) {
          summary.delta.repeated_walk_odometry_drops = walkOdometryDropCount;
        }
      }
    }

    const postMoveFrame = [
      summary.observation?.visual,
      summary.observation?.visuals?.at(-1),
    ].find((f): f is EnvironmentVisualFrame => Boolean(f?.dataUrl && validEnvironmentJpegDataUrl(f.dataUrl)));
    if (preMoveFrame?.dataUrl && postMoveFrame?.dataUrl && preMoveFrame.id !== postMoveFrame.id) {
      const visualChange = await computeVisualFrameChange(preMoveFrame.dataUrl, postMoveFrame.dataUrl);
      if (visualChange) {
        summary.delta.visual_change_mad = visualChange.visual_change_mad;
        summary.delta.visual_change_ncc = visualChange.visual_change_ncc;
      }
    }

    lastMotionCompletedAt = summary.motionCompletedAt;
    if (summary.observation) collector.setLatestObservation(summary.observation);
    if (summary.feedback) collector.setLatestFeedback(summary.feedback);

    if ((firstGoal?.kind === 'approach' || firstGoal?.kind === 'follow') && firstGoal.target?.frameId) {
      const fid = firstGoal.target.frameId;
      const retainedTarget = typeof execution.frame === 'function' ? execution.frame(fid) : undefined;
      if (retainedTarget?.id && validEnvironmentJpegDataUrl(retainedTarget.dataUrl) && isSafeObjectKey(fid)) {
        const prevEv = Object.hasOwn(observedFramesById, fid) ? observedFramesById[fid] : undefined;
        const targetMeas = isRecord(activeState.locomotion?.latest?.target)
          ? activeState.locomotion!.latest!.target as Record<string, any>
          : null;
        const exactRangeM = targetMeas?.available === true
          && typeof targetMeas.rangeMetres === 'number'
          && Number.isFinite(targetMeas.rangeMetres)
          && (targetMeas.frameId === fid || targetMeas.referenceFrameId === fid)
          ? Number(targetMeas.rangeMetres.toFixed(2))
          : undefined;
        const fallbackLabel = typeof item.args.target_label_or_id === 'string' && item.args.target_label_or_id.trim()
          ? item.args.target_label_or_id.trim()
          : 'target';
        observedFramesById[fid] = {
          frameId: fid,
          timestamp: prevEv?.timestamp || firstGoal.target.frameTimestamp || retainedTarget.timestamp || new Date().toISOString(),
          capturedPhoto: prevEv?.capturedPhoto ?? false,
          detections: prevEv?.detections?.length
            ? prevEv.detections
            : [{
                label: fallbackLabel,
                score: 1,
                box: firstGoal.target.box,
                ...(firstGoal.target.trackId ? { trackId: firstGoal.target.trackId } : {}),
              }],
          ...((prevEv?.depth || exactRangeM !== undefined || firstGoal.target.groundContact)
            ? {
                depth: {
                  rows: prevEv?.depth?.rows ?? 0,
                  columns: prevEv?.depth?.columns ?? 0,
                  values: prevEv?.depth?.values ?? [],
                  valid: prevEv?.depth?.valid ?? [],
                  ...(prevEv?.depth?.clearanceM !== undefined ? { clearanceM: prevEv.depth.clearanceM } : {}),
                  ...(exactRangeM !== undefined ? { rangeMetres: exactRangeM } : {}),
                  ...(firstGoal.target.groundContact ? { groundContact: firstGoal.target.groundContact } : {}),
                },
              }
            : {}),
        };
        if (!stepProducedReferentFrameId) stepProducedReferentFrameId = fid;
      }
    }

    const finalStep = item.activeTaskProgram.steps.at(-1);
    const fallbackAction = finalStep?.kind === 'action'
      ? finalStep.action
      : finalStep?.kind === 'behavior'
        ? finalStep.motion
        : undefined;
    latestBridgeRecord = {
      requestedActions: [activeState.action ?? fallbackAction ?? item.requestedAction ?? { type: 'move' }],
      commands: [{ id: summary.delta.action_id ?? '' }],
      status: String(summary.delta.status ?? 'completed'),
    };
    if (activeState.userInput) {
      const rawSteering = isRecord(activeState.userInput) ? activeState.userInput : {};
      const steeringText = typeof rawSteering.userMessage === 'string' ? rawSteering.userMessage.trim() : '';
      if (steeringText) {
        collector.steeringNotices.push({
          speaker: 'user',
          text: steeringText,
          timestamp: new Date().toISOString(),
          replaceGoal: false,
        });
      }
    }
    resultsByCallId.set(item.toolCallId, {
      delta: summary.delta,
      status: String(summary.delta.status ?? 'completed'),
    });
  }

  return {
    lastMotionCompletedAt,
    stepProducedReferentFrameId,
    walkOdometryDropCount,
    consecutiveLocomotionStalls,
    latestBridgeRecord,
  };
}
