import { randomUUID } from 'node:crypto';
import {
  getActiveEnvironmentDepthConsumer,
  getEnvironmentPerception,
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  perceptionFrameId,
  type EmbodiedTurnOrigin,
  type PendingToolDispatchItem,
} from '../../environment-interface/tool-loop.js';
import { resolveInspectedTrackIdsForSense } from '../../environment-interface/perception.js';
import {
  parseImagePointQueries,
  projectPointsFromDepthSpatial,
  type ImagePointQuery,
} from '../../environment-interface/vlm-image.js';
import { summarizeDepthSpatialClearance } from '../../environment-interface/active-task.js';
import type { EnvironmentCapabilities, EnvironmentObservation } from '../../environment-interface/types.js';
import type { NodeExecutionContext } from '../types.js';
import {
  extractDetailedRobotDiagnostics,
  projectSpatialCuriosityWithLoopState,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  filterPlausiblePassiveDetections,
  isTrackPresentInCurrentView,
} from './embodied-wait-telemetry.js';
import {
  checkPhysicalDispatchAvailability,
  isRecord,
  safePrepareEnvironmentCommand,
  type BodyAvailabilityInfo,
  type ToolCallDispatchCommon,
} from './embodied-dispatch-speech.js';

export function buildImmediateSenseSnapshot(
  sessionId: string,
  observation: EnvironmentObservation | null,
  pointQueries?: ImagePointQuery[],
  inspectedTrackIds?: readonly string[],
  obstructedSectors?: readonly number[],
  includeCuriosity = false,
): Record<string, unknown> {
  const latestObs = (sessionId ? getLatestEnvironmentObservation(sessionId) : null) ?? observation;
  const perception = sessionId ? getEnvironmentPerception(sessionId) : null;
  const state = isRecord(latestObs?.state) ? latestObs.state : {};
  const curiosity = projectSpatialCuriosityWithLoopState(
    state.spatialCuriosity,
    inspectedTrackIds,
    obstructedSectors,
  );
  const measurement = isRecord(state.locomotionMeasurement) ? state.locomotionMeasurement : null;
  const yaw = isRecord(measurement?.yaw) && typeof measurement.yaw.degrees === 'number'
    ? Math.round(measurement.yaw.degrees)
    : (typeof curiosity?.yaw_deg === 'number' ? curiosity.yaw_deg : undefined);
  const spatialClearance = summarizeDepthSpatialClearance(measurement?.position as any);
  const rawCenter = isRecord(measurement?.position) && isRecord(measurement.position.depthSpatial)
    && typeof measurement.position.depthSpatial.centerMetres === 'number'
    ? measurement.position.depthSpatial.centerMetres
    : undefined;
  const depthClearanceM = spatialClearance
    ? Number(spatialClearance.centerMetres.toFixed(2))
    : (rawCenter !== undefined ? Number(rawCenter.toFixed(2)) : undefined);
  const body = isRecord(state.body) ? state.body : null;
  const cameraOffline = body?.cameraReady === false;
  const frameId = cameraOffline
    ? null
    : (perception ? perceptionFrameId(perception) : (latestObs?.visual?.id ?? latestObs?.visuals?.at(-1)?.id ?? null));
  const detections = filterPlausiblePassiveDetections(perception?.objects).slice(0, 12).map(compactPerceptionObject);
  const projectedPoints = pointQueries && pointQueries.length > 0
    ? projectPointsFromDepthSpatial(pointQueries, latestObs)
    : undefined;
  const diagnostics = extractDetailedRobotDiagnostics(latestObs);
  return {
    status: 'ok',
    frame_id: frameId,
    ...(cameraOffline ? { camera_ready: false } : {}),
    ...(perception?.observedAt ? { observed_at: perception.observedAt } : {}),
    ...(yaw !== undefined ? { yaw_deg: yaw } : {}),
    ...(includeCuriosity && typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    detections,
    ...(includeCuriosity && curiosity ? { curiosity } : {}),
    ...(depthClearanceM !== undefined ? { depth_clearance_m: depthClearanceM } : {}),
    ...(projectedPoints ? { projected_points: projectedPoints } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

export function dispatchSenseEnvironmentTool(params: {
  common: ToolCallDispatchCommon;
  origin: EmbodiedTurnOrigin;
  instruction: string;
  sessionId: string;
  observation: EnvironmentObservation | null;
  capabilities: EnvironmentCapabilities | null;
  bodyInfo: BodyAvailabilityInfo;
  supportsImages: boolean;
  prior: EmbodiedLoopStateWithObstructions | null;
  baseState: EmbodiedLoopStateWithObstructions;
  context: NodeExecutionContext;
}): PendingToolDispatchItem {
  const {
    common, origin, instruction, sessionId, observation, capabilities,
    bodyInfo, supportsImages, prior, baseState, context,
  } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const wantsInspectFrame = args.inspect_frame === true;
  const wantsPhoto = args.capture_photo === true;
  const includeCuriosity = args.curiosity_sectors === true || origin === 'autonomy';

  if (
    args.points !== undefined
    && (
      !Array.isArray(args.points)
      || args.points.length > 16
      || (args.points.length > 0 && parseImagePointQueries(args.points).length !== args.points.length)
    )
  ) {
    return {
      toolCallId: callId,
      toolName,
      canonicalKey,
      args,
      duplicateMeta,
      kind: 'immediate',
      immediateResult: {
        ...buildImmediateSenseSnapshot(sessionId, observation, undefined, baseState.inspectedTrackIds, baseState.obstructedSectors, includeCuriosity),
        status: 'invalid_arguments',
        reason: 'invalid_arguments',
        error: 'sense_environment points must be 1..16 { label, point: [x, y] } entries with coordinates in [0, 1000]',
      },
    };
  }

  const pointQueries = parseImagePointQueries(args.points);
  const latestSenseObservation = (sessionId ? getLatestEnvironmentObservation(sessionId) : null) ?? observation;
  const senseBody = isRecord(latestSenseObservation?.state?.body)
    ? latestSenseObservation.state.body
    : (isRecord(observation?.state?.body) ? observation.state.body : null);
  if ((wantsInspectFrame || wantsPhoto) && senseBody?.cameraReady === false) {
    return {
      toolCallId: callId,
      toolName,
      canonicalKey,
      args,
      duplicateMeta,
      kind: 'immediate',
      immediateResult: {
        ...buildImmediateSenseSnapshot(sessionId, observation, pointQueries, baseState.inspectedTrackIds, baseState.obstructedSectors, includeCuriosity),
        status: 'camera_offline',
        frame_id: null,
        camera_ready: false,
        visual_unavailable: true,
        reason: 'camera_offline',
        error: 'Robot camera is offline (camera_ready: false)',
      },
    };
  }

  const awaitDepth = args.depth === true || pointQueries.length > 0 || (Boolean(capabilities?.visual) && (
    args.curiosity_sectors === true || (wantsInspectFrame && Boolean(prior?.lastMotionCompletedAt))
  ));
  const wantsDepth = awaitDepth || (Boolean(capabilities?.visual) && wantsInspectFrame);
  const markTrackId = typeof args.mark_inspected_track_id === 'string' ? args.mark_inspected_track_id.trim() : '';
  const currentPerception = sessionId ? getEnvironmentPerception(sessionId) : null;
  const perceptionStaleAfterMotion = Boolean(
    prior?.lastMotionCompletedAt
    && (!currentPerception || Date.parse(currentPerception.observedAt) < Date.parse(prior.lastMotionCompletedAt)),
  );
  const rawCuriosity = isRecord(latestSenseObservation?.state) ? latestSenseObservation.state.spatialCuriosity : undefined;
  const filteredCurrentPerception = currentPerception
    ? { ...currentPerception, objects: filterPlausiblePassiveDetections(currentPerception.objects) }
    : null;
  const deferExplicitTrackMark = Boolean(
    markTrackId
    && (wantsInspectFrame || wantsPhoto)
    && (
      perceptionStaleAfterMotion
      || !isTrackPresentInCurrentView(markTrackId, filteredCurrentPerception, rawCuriosity)
    ),
  );
  const priorInspectedSet = new Set(baseState.inspectedTrackIds ?? []);
  const markTrackIds = resolveInspectedTrackIdsForSense({
    explicitTrackId: deferExplicitTrackMark ? '' : markTrackId,
    pointQueries,
    inspectedFrame: wantsInspectFrame || wantsPhoto,
    spatialCuriosity: rawCuriosity,
    perception: filteredCurrentPerception,
    perceptionFresh: !perceptionStaleAfterMotion,
    onlyUninspectedInCuriosity: true,
  }).filter(tid => tid === markTrackId || !priorInspectedSet.has(tid));

  const needsFreshPerceptionRead = !wantsPhoto
    && !wantsInspectFrame
    && pointQueries.length === 0
    && !wantsDepth
    && markTrackIds.length === 0
    && Boolean(
      context.graphExecution
      && bodyInfo.bridgeEnabled
      && sessionId
      && !bodyInfo.bodyOffline
      && capabilities?.visual
      && (perceptionStaleAfterMotion || !currentPerception),
    );

  const needsBridgeWork = wantsInspectFrame
    || wantsPhoto
    || pointQueries.length > 0
    || wantsDepth
    || markTrackIds.length > 0
    || needsFreshPerceptionRead;
  if (!needsBridgeWork) {
    return {
      toolCallId: callId,
      toolName,
      canonicalKey,
      args,
      duplicateMeta,
      kind: 'immediate',
      immediateResult: buildImmediateSenseSnapshot(sessionId, observation, pointQueries, baseState.inspectedTrackIds, baseState.obstructedSectors, includeCuriosity),
    };
  }

  const senseAvail = checkPhysicalDispatchAvailability(
    bodyInfo,
    Boolean(context.graphExecution),
    wantsPhoto ? 'captureImage' : undefined,
  );
  if (!senseAvail.ok) {
    return {
      toolCallId: callId,
      toolName,
      canonicalKey,
      args,
      duplicateMeta,
      kind: 'immediate',
      immediateResult: {
        ...buildImmediateSenseSnapshot(sessionId, observation, pointQueries, baseState.inspectedTrackIds, baseState.obstructedSectors),
        status: !bodyInfo.bridgeEnabled
          ? 'rejected'
          : senseAvail.reason === 'capability_unavailable'
            ? 'rejected'
            : !sessionId
              ? 'unavailable'
              : bodyInfo.bodyOffline
                ? 'body_offline'
                : 'cached_only',
        reason: senseAvail.reason,
        error: senseAvail.error,
      },
    };
  }

  let preparedPhoto: ReturnType<typeof prepareEnvironmentCommand> | null = null;
  if (wantsPhoto) {
    const actionId = randomUUID();
    const prep = safePrepareEnvironmentCommand(
      { id: actionId, type: 'captureImage', sessionId },
      {
        allowedActions: ['captureImage'],
        sessionId,
        username: context.username,
        source: origin === 'human' ? 'user' : 'autonomy',
        correlationId: context.graphExecution!.executionId,
        originatingInstruction: instruction,
      },
    );
    if (!prep.ok) {
      return {
        toolCallId: callId,
        toolName,
        canonicalKey,
        args,
        duplicateMeta,
        kind: 'immediate',
        immediateResult: {
          ...buildImmediateSenseSnapshot(sessionId, observation, pointQueries, baseState.inspectedTrackIds, baseState.obstructedSectors),
          status: 'invalid_arguments',
          reason: 'invalid_arguments',
          error: prep.error,
        },
      };
    }
    preparedPhoto = prep.prepared;
  }

  const extraEffectIds: string[] = [];
  let primaryEffectId: string | undefined;
  let primaryActionId: string | undefined;

  if ((wantsInspectFrame && !wantsPhoto) || needsFreshPerceptionRead) {
    const eff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-visual-read:${sessionId}`,
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: {
          sessionId,
          vision: {
            operation: 'freshPerception',
            ...(wantsInspectFrame ? { includeVisual: true } : {}),
            includeMatchedVisual: true,
            ...(prior?.lastMotionCompletedAt ? { minObservedAt: prior.lastMotionCompletedAt } : {}),
          },
        },
      },
    });
    primaryEffectId ??= eff.effectId;
    if (primaryEffectId !== eff.effectId) extraEffectIds.push(eff.effectId);
  }

  if (markTrackIds.length > 0) {
    const eff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-mark-inspected:${sessionId}`,
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: { sessionId, vision: { operation: 'markInspected', trackIds: markTrackIds } },
      },
    });
    primaryEffectId ??= eff.effectId;
    if (primaryEffectId !== eff.effectId) extraEffectIds.push(eff.effectId);
  }

  if (wantsDepth) {
    const existingConsumer = getActiveEnvironmentDepthConsumer(sessionId, context.graphExecution.executionId);
    if (!existingConsumer) {
      const consumerId = `${context.graphExecution.executionId}:sense-depth`;
      const eff = context.graphExecution.dispatch({
        kind: 'coordinator_work',
        payload: {
          type: 'generic',
          handler: 'environment.visual-read',
          resource: `environment-depth-acquire:${consumerId}`,
          ...(!awaitDepth ? { executionScope: 'independent' as const } : {}),
          source: 'environment',
          username: context.username,
          maxAttempts: 1,
          input: { sessionId, vision: { operation: 'depthDemand', consumerId, enabled: true } },
        },
      });
      if (awaitDepth) {
        primaryEffectId ??= eff.effectId;
        if (primaryEffectId !== eff.effectId) extraEffectIds.push(eff.effectId);
      }
    }
  }

  if (pointQueries.length > 0) {
    const eff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-visual-read:${sessionId}`,
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: {
          sessionId,
          vision: {
            operation: 'pointRanges',
            points: pointQueries,
          },
        },
      },
    });
    primaryEffectId ??= eff.effectId;
    if (primaryEffectId !== eff.effectId) extraEffectIds.push(eff.effectId);
  }

  if (wantsPhoto && preparedPhoto) {
    const eff = context.graphExecution!.dispatch({
      kind: 'coordinator_work',
      actionId: preparedPhoto.input.id,
      payload: preparedPhoto,
    });
    primaryActionId = preparedPhoto.input.id;
    if (primaryEffectId) extraEffectIds.push(primaryEffectId);
    primaryEffectId = eff.effectId;
  }

  if (!primaryEffectId && !primaryActionId) {
    return {
      toolCallId: callId,
      toolName,
      canonicalKey,
      args,
      duplicateMeta,
      kind: 'immediate',
      immediateResult: buildImmediateSenseSnapshot(sessionId, observation, pointQueries, baseState.inspectedTrackIds, baseState.obstructedSectors, includeCuriosity),
    };
  }

  return {
    toolCallId: callId,
    toolName,
    canonicalKey,
    args,
    duplicateMeta,
    kind: wantsPhoto ? 'capture_photo' : 'visual_read',
    actionId: primaryActionId,
    effectId: primaryEffectId,
    extraEffectIds,
    sessionId,
    requestedAction: wantsPhoto ? { id: primaryActionId, type: 'captureImage' } : undefined,
    attachImage: (wantsPhoto || wantsInspectFrame) && supportsImages,
    includeCuriosity,
  };
}
