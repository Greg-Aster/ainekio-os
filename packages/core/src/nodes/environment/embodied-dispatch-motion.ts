import { randomUUID } from 'node:crypto';
import {
  getEnvironmentPerception,
  getLatestEnvironmentObservation,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  perceptionFrameId,
  type EmbodiedTurnOrigin,
  type PendingToolDispatchItem,
} from '../../environment-interface/tool-loop.js';
import {
  buildPointTargetGeometry,
  parseImagePointPair,
} from '../../environment-interface/vlm-image.js';
import type {
  EnvironmentAction,
  EnvironmentLocomotionGoal,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import {
  PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
  evaluatePreDispatchTranslationObstacle,
  type EnvironmentTaskProgram,
} from '../../environment-interface/active-task.js';
import type { EnvironmentTaskDecision } from '../../environment-interface/task-selection.js';
import type { NodeExecutionContext } from '../types.js';
import {
  findMatchingPerceptionObject,
  instructionExplicitlyRequestsServoRelease,
  isSectorMarkedBlockedInObservation,
  normalizeMoveSpeedPercent,
  resolveCurrentHeadingSectorForMove,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
import { filterPlausiblePassiveDetections } from './embodied-wait-telemetry.js';
import {
  checkPhysicalDispatchAvailability,
  isRecord,
  isSafeObjectKey,
  safePrepareEnvironmentCommand,
  type BodyAvailabilityInfo,
  type ToolCallDispatchCommon,
} from './embodied-dispatch-speech.js';

export function normalizeMoveDirection(direction: unknown): 'forward' | 'back' | 'left' | 'right' {
  if (direction === 'backward' || direction === 'back') return 'back';
  if (direction === 'left') return 'left';
  if (direction === 'right') return 'right';
  return 'forward';
}

function selectApproachVisualFrame(
  observation: EnvironmentObservation | null,
  sessionId: string,
  expectedFrameId?: string,
): EnvironmentVisualFrame | undefined {
  const latestObs = sessionId ? getLatestEnvironmentObservation(sessionId) : null;
  const candidates = [
    observation?.visual,
    observation?.visuals?.at(-1),
    latestObs?.visual,
    latestObs?.visuals?.at(-1),
  ].filter((frame): frame is EnvironmentVisualFrame => Boolean(
    frame?.id && frame?.timestamp && (!expectedFrameId || frame.id === expectedFrameId),
  ));
  return candidates.find(frame => Boolean(frame.dataUrl)) ?? candidates[0];
}

export function buildMoveActiveTaskProgram(
  args: Record<string, unknown>,
  observation: EnvironmentObservation | null,
  sessionId: string,
  instruction: string,
  retainedLastFrame?: EnvironmentVisualFrame,
  fallbackFrameRef?: { frameId: string; timestamp: string },
): {
  program?: EnvironmentTaskProgram;
  decision?: EnvironmentTaskDecision;
  visualFrame?: EnvironmentVisualFrame;
  approachFrameId?: string;
  targetNotVisible?: Record<string, unknown>;
  error?: string;
} {
  const mode = typeof args.mode === 'string' ? args.mode : '';
  const speed = normalizeMoveSpeedPercent(args.speed);

  if (mode === 'relative_turn') {
    const rawDegrees = typeof args.degrees === 'number' && Number.isFinite(args.degrees) ? args.degrees : 0;
    const dirOverride = args.direction === 'right'
      ? 'right'
      : (args.direction === 'left' ? 'left' : undefined);
    const degrees = rawDegrees !== 0
      ? (dirOverride === 'right'
          ? -Math.abs(rawDegrees)
          : dirOverride === 'left'
            ? Math.abs(rawDegrees)
            : rawDegrees)
      : (dirOverride === 'right' ? -90 : 90);
    const direction: 'left' | 'right' = degrees >= 0 ? 'left' : 'right';
    const absDeg = Math.abs(degrees);
    const scaledTolerance = Math.min(8, Math.max(1.5, Number((absDeg * 0.35).toFixed(2))));
    const halfTolerance = Number((absDeg * 0.5).toFixed(2));
    const tolerance = scaledTolerance < absDeg
      ? scaledTolerance
      : (halfTolerance > 0 && halfTolerance < absDeg ? halfTolerance : absDeg * 0.5);
    const locomotionGoal: EnvironmentLocomotionGoal = {
      kind: 'relativeTurn',
      degrees,
      tolerance,
    };
    return {
      program: {
        steps: [{
          kind: 'action',
          action: {
            type: 'move',
            direction,
            continuous: true,
            durationMs: 0,
            ...(speed !== undefined ? { speed } : {}),
            locomotionGoal,
          },
        }],
      },
      decision: {
        outcome: 'act',
        objective: instruction || `Turn ${degrees} degrees`,
        completionCriteria: `Relative turn of ${degrees} degrees completes.`,
        reason: `Embodied tool call move_body(relative_turn, ${degrees} deg)`,
        objectiveComplete: false,
        continuationPolicy: 'bounded',
        requiredCompletionBasis: 'action_result',
      },
    };
  }

  if (mode === 'walk') {
    const direction = normalizeMoveDirection(args.direction);
    const metres = typeof args.meters === 'number' && Number.isFinite(args.meters) && args.meters > 0
      ? args.meters
      : 0.5;
    const locomotionGoal: EnvironmentLocomotionGoal = {
      kind: 'distance',
      direction,
      metres,
      tolerance: Math.min(0.15, Math.max(0.05, metres * 0.2)),
    };
    return {
      program: {
        steps: [{
          kind: 'action',
          action: {
            type: 'move',
            direction,
            continuous: true,
            durationMs: 0,
            ...(speed !== undefined ? { speed } : {}),
            locomotionGoal,
          },
        }],
      },
      decision: {
        outcome: 'act',
        objective: instruction || `Walk ${direction} ${metres}m`,
        completionCriteria: `Metric displacement ${metres}m ${direction} completes.`,
        reason: `Embodied tool call move_body(walk, ${direction}, ${metres}m)`,
        objectiveComplete: false,
        continuationPolicy: 'bounded',
        requiredCompletionBasis: 'action_result',
      },
    };
  }

  if (mode === 'approach') {
    const hasTargetPointArg = args.target_point !== undefined;
    const targetPoint = parseImagePointPair(args.target_point);
    if (hasTargetPointArg && !targetPoint) {
      return {
        error: 'move_body(mode="approach") target_point must be [x, y] with numeric coordinates in [0, 1000]',
      };
    }
    const target = typeof args.target_label_or_id === 'string' ? args.target_label_or_id.trim() : '';
    if (!targetPoint && !target) {
      return { error: 'move_body(mode="approach") requires target_point [x, y] or target_label_or_id' };
    }
    const stopMeters = typeof args.stop_meters === 'number' && Number.isFinite(args.stop_meters) && args.stop_meters > 0
      ? args.stop_meters
      : 0.45;
    const perception = sessionId ? getEnvironmentPerception(sessionId) : null;
    const matchedObj = target
      ? findMatchingPerceptionObject(perception?.objects, target)
      : undefined;

    if (targetPoint) {
      const exactPerceptionFrameId = perception ? perceptionFrameId(perception) : undefined;
      const matchedVisualFrame = retainedLastFrame
        ?? selectApproachVisualFrame(observation, sessionId, fallbackFrameRef?.frameId)
        ?? selectApproachVisualFrame(observation, sessionId, exactPerceptionFrameId);
      const targetFrameId = matchedVisualFrame?.id ?? fallbackFrameRef?.frameId ?? exactPerceptionFrameId;
      const targetFrameTimestamp = matchedVisualFrame?.timestamp ?? fallbackFrameRef?.timestamp ?? perception?.observedAt;
      if (!targetFrameId || !targetFrameTimestamp) {
        return {
          targetNotVisible: {
            status: 'target_not_visible',
            ...(target ? { target } : {}),
            target_point: targetPoint,
            visible_detections: filterPlausiblePassiveDetections(perception?.objects).slice(0, 10).map(compactPerceptionObject),
            hint: 'No camera frame is available to anchor target_point. Call sense_environment(inspect_frame=true) first, then pass target_point=[x, y].',
          },
        };
      }
      const { groundContact, box } = buildPointTargetGeometry(targetPoint);
      const targetDesc = target || `[${Math.round(targetPoint[0])}, ${Math.round(targetPoint[1])}]`;
      const locomotionGoal: EnvironmentLocomotionGoal = {
        kind: 'approach',
        target: {
          frameId: targetFrameId,
          frameTimestamp: targetFrameTimestamp,
          box,
          groundContact,
          ...(matchedObj?.trackId ? { trackId: matchedObj.trackId } : {}),
          ...(perception?.queryId && matchedObj?.trackId ? { queryId: perception.queryId } : {}),
        },
        proximity: {
          kind: 'metric',
          metres: stopMeters,
          tolerance: Math.min(0.15, Math.max(0.05, stopMeters * 0.25)),
        },
      };
      return {
        visualFrame: matchedVisualFrame,
        approachFrameId: targetFrameId,
        program: {
          steps: [{
            kind: 'action',
            action: {
              type: 'move',
              direction: 'forward',
              continuous: true,
              durationMs: 0,
              ...(speed !== undefined ? { speed } : {}),
              locomotionGoal,
            },
          }],
        },
        decision: {
          outcome: 'act',
          objective: instruction || `Approach ${targetDesc}`,
          completionCriteria: `Reach within ${stopMeters}m of ${targetDesc}.`,
          reason: `Embodied tool call move_body(approach, ${targetDesc}, point=[${Math.round(targetPoint[0])},${Math.round(targetPoint[1])}], stop=${stopMeters}m)`,
          objectiveComplete: false,
          continuationPolicy: 'bounded',
          requiredCompletionBasis: 'visual_observation',
        },
      };
    }

    const exactFrameId = perception ? perceptionFrameId(perception) : undefined;
    const matchedVisualFrame = selectApproachVisualFrame(observation, sessionId, exactFrameId);
    const targetFrameId = exactFrameId ?? matchedVisualFrame?.id;
    const targetFrameTimestamp = perception?.observedAt ?? matchedVisualFrame?.timestamp;
    if (!matchedObj?.box || !targetFrameId || !targetFrameTimestamp) {
      return {
        targetNotVisible: {
          status: 'target_not_visible',
          target,
          visible_detections: filterPlausiblePassiveDetections(perception?.objects).slice(0, 10).map(compactPerceptionObject),
          hint: 'Named target is not currently visible in camera detections. Use sense_environment(inspect_frame=true) to view the scene and pass target_point=[x, y] to move_body(mode="approach"), or use move_body(mode="relative_turn" or "walk") to look around.',
        },
      };
    }
    const groundContact = {
      x: Math.min(1, Math.max(0, matchedObj.box.x + matchedObj.box.width / 2)),
      y: Math.min(1, Math.max(0, matchedObj.box.y + matchedObj.box.height)),
    };
    const locomotionGoal: EnvironmentLocomotionGoal = {
      kind: 'approach',
      target: {
        frameId: targetFrameId,
        frameTimestamp: targetFrameTimestamp,
        box: matchedObj.box,
        groundContact,
        ...(matchedObj.trackId ? { trackId: matchedObj.trackId } : {}),
        ...(perception?.queryId ? { queryId: perception.queryId } : {}),
      },
      proximity: {
        kind: 'metric',
        metres: stopMeters,
        tolerance: Math.min(0.15, Math.max(0.05, stopMeters * 0.25)),
      },
    };
    return {
      visualFrame: matchedVisualFrame,
      approachFrameId: targetFrameId,
      program: {
        steps: [{
          kind: 'action',
          action: {
            type: 'move',
            direction: 'forward',
            continuous: true,
            durationMs: 0,
            ...(speed !== undefined ? { speed } : {}),
            locomotionGoal,
          },
        }],
      },
      decision: {
        outcome: 'act',
        objective: instruction || `Approach ${target}`,
        completionCriteria: `Reach within ${stopMeters}m of ${target}.`,
        reason: `Embodied tool call move_body(approach, ${target}, stop=${stopMeters}m)`,
        objectiveComplete: false,
        continuationPolicy: 'bounded',
        requiredCompletionBasis: 'visual_observation',
      },
    };
  }

  return { error: `Unsupported move_body mode: "${mode}"` };
}

export function dispatchMoveBodyTool(params: {
  common: ToolCallDispatchCommon;
  origin: EmbodiedTurnOrigin;
  instruction: string;
  sessionId: string;
  observation: EnvironmentObservation | null;
  lastFrameId: string | null;
  bodyInfo: BodyAvailabilityInfo;
  baseState: EmbodiedLoopStateWithObstructions;
  plannedCoarticulation?: EnvironmentAction['coarticulation'];
  context: NodeExecutionContext;
}): PendingToolDispatchItem {
  const {
    common, origin, instruction, sessionId, observation,
    lastFrameId, bodyInfo, baseState, plannedCoarticulation, context,
  } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const mode = typeof args.mode === 'string' ? args.mode : '';
  const requiredMoveAction: EnvironmentAction['type'] | undefined = mode === 'stop'
    ? 'stop'
    : (mode === 'walk' || mode === 'relative_turn' || mode === 'approach')
      ? 'move'
      : undefined;
  const moveAvail = checkPhysicalDispatchAvailability(bodyInfo, Boolean(context.graphExecution), requiredMoveAction);
  if (!moveAvail.ok) {
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: { status: 'rejected', reason: moveAvail.reason, error: moveAvail.error },
    };
  }

  if (mode === 'stop') {
    const actionId = randomUUID();
    const detach = args.release_servos === true
      && instructionExplicitlyRequestsServoRelease(origin, instruction);
    const prep = safePrepareEnvironmentCommand(
      { id: actionId, type: 'stop', sessionId, detach },
      {
        allowedActions: ['stop'],
        sessionId,
        username: context.username,
        source: origin === 'human' ? 'user' : 'autonomy',
        correlationId: context.graphExecution!.executionId,
        originatingInstruction: instruction,
      },
    );
    if (!prep.ok) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
      };
    }
    const prepared = prep.prepared;
    const eff = context.graphExecution!.dispatch({
      kind: 'coordinator_work',
      actionId: prepared.input.id,
      payload: prepared,
    });
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'environment_action',
      actionId: prepared.input.id, effectId: eff.effectId, sessionId,
      requestedAction: { id: prepared.input.id, type: 'stop', detach },
    };
  }

  const latestMoveObservation = (sessionId ? getLatestEnvironmentObservation(sessionId) : null) ?? observation;
  if (mode === 'walk' || mode === 'approach') {
    const walkDir = mode === 'approach' ? 'forward' : normalizeMoveDirection(args.direction);
    const obsMeasurement = isRecord(latestMoveObservation?.state) && isRecord(latestMoveObservation!.state.locomotionMeasurement)
      ? latestMoveObservation!.state.locomotionMeasurement
      : null;
    if (walkDir === 'forward') {
      const forwardBlock = evaluatePreDispatchTranslationObstacle(obsMeasurement, 'forward');
      if (forwardBlock) {
        return {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: {
            status: 'obstacle_blocked',
            reason: forwardBlock.reason,
            clearance_m: forwardBlock.clearanceMetres,
            min_required_clearance_m: PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
            ...(forwardBlock.bearingDeg !== undefined ? { obstacle_bearing_deg: forwardBlock.bearingDeg } : {}),
            ...(forwardBlock.openTurnDirection ? { suggested_turn: forwardBlock.openTurnDirection } : {}),
            error: forwardBlock.error,
          },
        };
      }
    } else if (walkDir === 'back') {
      const rearBlock = evaluatePreDispatchTranslationObstacle(obsMeasurement, 'back');
      const headingSector = resolveCurrentHeadingSectorForMove(latestMoveObservation);
      const rearSector = headingSector !== null ? (headingSector + 4) % 8 : null;
      const rearSectorObstructed = rearSector !== null
        && isSectorMarkedBlockedInObservation(latestMoveObservation, rearSector, baseState.obstructedSectors);
      if (rearBlock || rearSectorObstructed) {
        return {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: rearBlock
            ? {
                status: 'obstacle_blocked',
                reason: rearBlock.reason,
                rear_clearance_m: rearBlock.clearanceMetres,
                min_required_clearance_m: PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
                ...(rearBlock.bearingDeg !== undefined ? { obstacle_bearing_deg: rearBlock.bearingDeg } : {}),
                ...(rearSector !== null && rearSectorObstructed ? { obstructed_rear_sector: rearSector } : {}),
                error: rearBlock.error,
              }
            : {
                status: 'obstacle_blocked',
                reason: 'rear_sector_obstructed',
                obstructed_rear_sector: rearSector,
                error: `Rear sector ${rearSector} is already marked obstructed from a prior stall; rotate in place instead of backing up blindly.`,
              },
        };
      }
    }
  }

  const retainedLastFrame = lastFrameId && typeof context.graphExecution?.frame === 'function'
    ? context.graphExecution.frame(lastFrameId)
    : undefined;
  const priorEvidence = lastFrameId && isSafeObjectKey(lastFrameId) && baseState.observedFramesById && Object.hasOwn(baseState.observedFramesById, lastFrameId)
    ? baseState.observedFramesById[lastFrameId]
    : undefined;
  const fallbackFrameRef = priorEvidence?.frameId && priorEvidence.timestamp
    ? { frameId: priorEvidence.frameId, timestamp: priorEvidence.timestamp }
    : undefined;
  const built = buildMoveActiveTaskProgram(
    args, observation, sessionId, instruction, retainedLastFrame, fallbackFrameRef,
  );
  if (built.targetNotVisible) {
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: built.targetNotVisible,
    };
  }
  if (built.error || !built.program || !built.decision) {
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: { status: 'invalid_arguments', error: built.error || 'Could not construct locomotion program' },
    };
  }
  if (built.visualFrame?.dataUrl) {
    context.graphExecution!.recordFrames?.([built.visualFrame]);
  }
  if (plannedCoarticulation && built.program.steps[0]?.kind === 'action') {
    built.program.steps[0] = {
      ...built.program.steps[0],
      action: { ...built.program.steps[0].action, coarticulation: plannedCoarticulation },
    };
  }
  return {
    toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'active_task',
    activeTaskProgram: built.program, activeTaskDecision: built.decision, sessionId,
    requestedAction: { type: 'move', mode, ...args },
  };
}
