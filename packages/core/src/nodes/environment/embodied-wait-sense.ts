import {
  getEnvironmentPerception,
  getLatestEnvironmentObservation,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  perceptionFrameId,
  wrapSignedYawDeg,
  type PendingToolDispatchItem,
  type RetainedObservationEvidence,
} from '../../environment-interface/tool-loop.js';
import {
  normalizeEnvironmentPerception,
  resolveInspectedTrackIdsForSense,
  type EnvironmentPerception,
} from '../../environment-interface/perception.js';
import type {
  EnvironmentFeedback,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import {
  computeVisualFrameChange,
  parseImagePointQueries,
  projectPointsFromDepthSpatial,
  type ImagePointQuery,
} from '../../environment-interface/vlm-image.js';
import { summarizeDepthSpatialClearance } from '../../environment-interface/active-task.js';
import type { NodeExecutionContext } from '../types.js';
import {
  extractDetailedRobotDiagnostics,
  projectSpatialCuriosityWithLoopState,
  type EmbodiedDispatchStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  filterPlausiblePassiveDetections,
  isRecord,
  isSafeObjectKey,
  isTrackPresentInCurrentView,
  type ResolvedPendingCallResult,
} from './embodied-wait-telemetry.js';
import type { ReceiptCollector } from './embodied-wait-events.js';
import { buildSenseEvidence } from './embodied-wait-visual-evidence.js';

const FRESH_INSPECT_VISUAL_MAX_AGE_MS = 2_500;

export function isFreshObservationVisualFrame(
  frame: EnvironmentVisualFrame | null | undefined,
  options?: {
    nowMs?: number;
    lastMotionCompletedAt?: string | null;
    maxAgeMs?: number;
  },
): frame is EnvironmentVisualFrame {
  if (
    !frame
    || typeof frame.id !== 'string'
    || !frame.id.trim()
    || !validEnvironmentJpegDataUrl(frame.dataUrl)
  ) {
    return false;
  }
  const tsMs = typeof frame.timestamp === 'string' ? Date.parse(frame.timestamp) : NaN;
  if (!Number.isFinite(tsMs)) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? FRESH_INSPECT_VISUAL_MAX_AGE_MS;
  const ageMs = nowMs - tsMs;
  if (ageMs < -50 || ageMs > maxAgeMs) return false;
  if (options?.lastMotionCompletedAt) {
    const motionMs = Date.parse(options.lastMotionCompletedAt);
    if (Number.isFinite(motionMs) && tsMs < motionMs - 50) return false;
  }
  return true;
}

export function summarizeSenseDelta(
  sessionId: string,
  capturedFrame: EnvironmentVisualFrame | null,
  workResults: Array<Record<string, unknown>>,
  feedback?: EnvironmentFeedback,
  requestedPoints?: ImagePointQuery[],
  options?: {
    priorInspectedTrackIds?: readonly string[];
    priorObstructedSectors?: readonly number[];
    explicitTrackId?: string;
    inspectedFrame?: boolean;
    capturedPhoto?: boolean;
    lastMotionCompletedAt?: string | null;
    missingCapturedFrame?: boolean;
    fallbackObservation?: EnvironmentObservation | null;
    rejectedStaleVisual?: { id?: string; observedAt: string; ageMs: number } | null;
    includeCuriosity?: boolean;
  },
): {
  delta: Record<string, unknown>;
  allInspectedTrackIds: string[];
  unforwardedTrackIds: string[];
} {
  const latestObs = (sessionId ? (getLatestEnvironmentObservation(sessionId) ?? null) : null)
    ?? options?.fallbackObservation
    ?? null;
  const nowMs = Date.now();
  let inlinePerception: EnvironmentPerception | null = null;
  let invalidPerceptionObservedAt: string | undefined;
  let invalidPerceptionError: string | undefined;
  let inlineSpatialCuriosity: Record<string, unknown> | null = null;
  let depthClearanceM: number | undefined;
  let gatewayProjectedPoints: Array<Record<string, unknown>> | undefined;
  const markedByGateway: string[] = [];

  for (const res of workResults) {
    if (isRecord(res.vision)) {
      if (isRecord(res.vision.perception)) {
        try {
          const normalized = normalizeEnvironmentPerception(res.vision.perception);
          if (nowMs >= Date.parse(normalized.expiresAt)) {
            invalidPerceptionObservedAt ??= normalized.observedAt;
            invalidPerceptionError ??= 'Perception validity window expired before inspection completed.';
          } else {
            inlinePerception = normalized;
          }
        } catch (error) {
          if (typeof res.vision.perception.observedAt === 'string' && res.vision.perception.observedAt.trim()) {
            invalidPerceptionObservedAt ??= res.vision.perception.observedAt.trim();
          }
          invalidPerceptionError ??= error instanceof Error ? error.message : String(error);
        }
      }
      if (isRecord(res.vision.spatialCuriosity)) {
        inlineSpatialCuriosity = res.vision.spatialCuriosity;
      }
      if (res.vision.operation === 'markInspected') {
        const rawMarked = Array.isArray(res.vision.markedTrackIds)
          ? res.vision.markedTrackIds
          : (Array.isArray(res.vision.inspected) ? res.vision.inspected : []);
        for (const tid of rawMarked) {
          if (typeof tid === 'string' && tid.trim() && !markedByGateway.includes(tid.trim())) {
            markedByGateway.push(tid.trim());
          }
        }
      }
      if (res.vision.operation === 'pointRanges' && Array.isArray(res.vision.points)) {
        gatewayProjectedPoints = res.vision.points.filter(isRecord);
      }
      const pos = isRecord(res.vision.locomotionMeasurement) && isRecord(res.vision.locomotionMeasurement.position)
        ? res.vision.locomotionMeasurement.position
        : null;
      const gridClearance = summarizeDepthSpatialClearance(pos as any);
      if (gridClearance) {
        depthClearanceM = Number(gridClearance.centerMetres.toFixed(2));
      } else if (isRecord(pos?.depthSpatial) && typeof pos.depthSpatial.centerMetres === 'number') {
        depthClearanceM = Number(pos.depthSpatial.centerMetres.toFixed(2));
      }
    }
  }

  if (!inlinePerception && isRecord(capturedFrame?.metadata) && isRecord(capturedFrame.metadata.recognition)) {
    try {
      inlinePerception = normalizeEnvironmentPerception(capturedFrame.metadata.recognition);
    } catch {
      // Ignore malformed frame metadata recognition.
    }
  }
  const perceptionFromFrame = Boolean(inlinePerception);
  const perception = inlinePerception ?? (sessionId ? getEnvironmentPerception(sessionId) : null);
  const perceptionFresh = Boolean(
    perception
    && (
      perceptionFromFrame
      || !options?.lastMotionCompletedAt
      || !Number.isFinite(Date.parse(options.lastMotionCompletedAt))
      || (Number.isFinite(Date.parse(perception.observedAt))
        && Date.parse(perception.observedAt) >= Date.parse(options.lastMotionCompletedAt) - 50)
    ),
  );
  const obsState = isRecord(latestObs?.state) ? latestObs.state : {};
  const rawCuriositySource = inlineSpatialCuriosity ?? obsState.spatialCuriosity;
  const failed = Boolean(
    options?.missingCapturedFrame
    || (feedback && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(feedback.type)),
  );
  const priorInspected = (options?.priorInspectedTrackIds ?? [])
    .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
    .map(id => id.trim());
  const priorSet = new Set(priorInspected);
  const explicitTrackId = options?.explicitTrackId?.trim() || '';
  const hasInspectedFrameEvidence = Boolean(
    options?.inspectedFrame && (capturedFrame || perceptionFromFrame || perceptionFresh),
  );
  const filteredPerceptionObjects = filterPlausiblePassiveDetections(perception?.objects);
  const filteredPerception = perception ? { ...perception, objects: filteredPerceptionObjects } : null;
  const explicitTrackVerified = Boolean(
    explicitTrackId
    && (
      !hasInspectedFrameEvidence
      || !perceptionFresh
      || !filteredPerception
      || isTrackPresentInCurrentView(explicitTrackId, filteredPerception, rawCuriositySource)
    ),
  );
  const effectiveExplicitTrackId = explicitTrackVerified ? explicitTrackId : '';
  const verifiedMarkedByGateway = explicitTrackId && !explicitTrackVerified
    ? markedByGateway.filter(tid => tid !== explicitTrackId)
    : markedByGateway;

  const curiosityMatched = !failed
    ? resolveInspectedTrackIdsForSense({
        explicitTrackId: effectiveExplicitTrackId,
        pointQueries: requestedPoints,
        inspectedFrame: hasInspectedFrameEvidence,
        spatialCuriosity: rawCuriositySource,
        perception: filteredPerception,
        perceptionFresh,
        onlyUninspectedInCuriosity: true,
      })
    : [];
  const observedInFrame = !failed
    ? resolveInspectedTrackIdsForSense({
        explicitTrackId: effectiveExplicitTrackId,
        pointQueries: requestedPoints,
        inspectedFrame: hasInspectedFrameEvidence,
        spatialCuriosity: rawCuriositySource,
        perception: filteredPerception,
        perceptionFresh,
        onlyUninspectedInCuriosity: false,
      })
    : [];
  const newlyInspectedTrackIds: string[] = [];
  const addUnique = (list: string[], id: string) => {
    const trimmed = id.trim();
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  };
  for (const tid of verifiedMarkedByGateway) addUnique(newlyInspectedTrackIds, tid);
  for (const tid of curiosityMatched) {
    if (!priorSet.has(tid) || (effectiveExplicitTrackId && tid === effectiveExplicitTrackId)) {
      addUnique(newlyInspectedTrackIds, tid);
    }
  }
  const unforwardedTrackIds = curiosityMatched.filter(
    tid => !verifiedMarkedByGateway.includes(tid) && !priorSet.has(tid),
  );
  const allInspectedTrackIds: string[] = [];
  for (const tid of priorInspected) addUnique(allInspectedTrackIds, tid);
  for (const tid of newlyInspectedTrackIds) addUnique(allInspectedTrackIds, tid);
  for (const tid of observedInFrame) addUnique(allInspectedTrackIds, tid);

  const curiosity = projectSpatialCuriosityWithLoopState(
    rawCuriositySource,
    allInspectedTrackIds,
    options?.priorObstructedSectors,
  );
  const measurement = isRecord(obsState.locomotionMeasurement) ? obsState.locomotionMeasurement : null;
  if (depthClearanceM === undefined && isRecord(measurement?.position)) {
    const fallbackClearance = summarizeDepthSpatialClearance(measurement.position as any);
    if (fallbackClearance) {
      depthClearanceM = Number(fallbackClearance.centerMetres.toFixed(2));
    } else if (isRecord(measurement.position.depthSpatial) && typeof measurement.position.depthSpatial.centerMetres === 'number') {
      depthClearanceM = Number(measurement.position.depthSpatial.centerMetres.toFixed(2));
    }
  }
  const yaw = typeof curiosity?.yaw_deg === 'number'
    ? curiosity.yaw_deg
    : (isRecord(measurement?.yaw) && typeof measurement.yaw.degrees === 'number' && Number.isFinite(measurement.yaw.degrees)
      ? wrapSignedYawDeg(measurement.yaw.degrees)
      : undefined);

  const detections = filteredPerceptionObjects.slice(0, 12).map(compactPerceptionObject);

  let projectedPoints: unknown[] | undefined = gatewayProjectedPoints;
  const gatewayHasAvailablePoint = Boolean(gatewayProjectedPoints?.some(entry => entry.available === true));
  if (requestedPoints && requestedPoints.length > 0 && !gatewayHasAvailablePoint) {
    const fallbackPoints = projectPointsFromDepthSpatial(requestedPoints, latestObs);
    if (fallbackPoints.some(entry => entry.available === true) || !gatewayProjectedPoints) {
      projectedPoints = fallbackPoints;
    }
  }

  const fallbackObsFrameId = options?.inspectedFrame
    ? null
    : (latestObs?.visual?.id ?? latestObs?.visuals?.at(-1)?.id ?? null);
  const frameId = capturedFrame?.id
    ?? (perception && (!options?.inspectedFrame || perceptionFresh)
      ? perceptionFrameId(perception)
      : fallbackObsFrameId);
  const staleObservedAt = !capturedFrame && !perception
    ? (options?.rejectedStaleVisual?.observedAt ?? invalidPerceptionObservedAt)
    : undefined;
  const staleObsMs = staleObservedAt ? Date.parse(staleObservedAt) : NaN;
  const staleAgeMs = staleObservedAt
    ? (options?.rejectedStaleVisual?.ageMs ?? (Number.isFinite(staleObsMs) ? Math.max(0, nowMs - staleObsMs) : undefined))
    : undefined;
  const frameStale = Boolean(staleObservedAt);
  const visualUnavailable = Boolean(
    options?.inspectedFrame
    && !options?.capturedPhoto
    && !options?.missingCapturedFrame
    && !failed
    && !capturedFrame,
  );
  const status = options?.missingCapturedFrame
    ? 'missing_frame'
    : (failed && feedback ? feedback.type : (frameStale ? 'stale_frame' : 'ok'));
  const diagnostics = extractDetailedRobotDiagnostics(latestObs);
  const delta: Record<string, unknown> = {
    status,
    frame_id: frameStale ? null : frameId,
    ...(frameStale ? { frame_stale: true } : {}),
    ...(visualUnavailable ? { visual_unavailable: true } : {}),
    ...(options?.capturedPhoto === true && !options?.missingCapturedFrame && !failed && Boolean(frameId)
      ? { photo_captured: true }
      : {}),
    ...(perception?.observedAt
      ? { observed_at: perception.observedAt }
      : (staleObservedAt ? { observed_at: staleObservedAt } : {})),
    ...(staleAgeMs !== undefined ? { age_ms: staleAgeMs } : {}),
    ...(yaw !== undefined ? { yaw_deg: yaw } : {}),
    ...(options?.includeCuriosity && typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    detections,
    ...(newlyInspectedTrackIds.length > 0 ? { inspected: newlyInspectedTrackIds } : {}),
    ...(options?.includeCuriosity && curiosity ? { curiosity } : {}),
    ...(depthClearanceM !== undefined ? { depth_clearance_m: depthClearanceM } : {}),
    ...(projectedPoints && projectedPoints.length > 0 ? { projected_points: projectedPoints } : {}),
    ...(diagnostics ? { diagnostics } : {}),
    ...(options?.missingCapturedFrame
      ? { error: 'Correlated camera observation arrived without a valid JPEG frame.' }
      : (failed && feedback?.message
        ? { error: feedback.message }
        : (frameStale && invalidPerceptionError ? { error: invalidPerceptionError } : {}))),
  };
  return { delta, allInspectedTrackIds, unforwardedTrackIds };
}

export async function resolveVisualReadOrCaptureItem(params: {
  item: PendingToolDispatchItem;
  state: EmbodiedDispatchStateWithObstructions;
  collector: ReceiptCollector;
  priorStepFrameId: string | null;
  lastMotionCompletedAt: string | null;
  loopInspectedTrackIds: Set<string>;
  loopObstructedSectors: ReadonlySet<number>;
  observedFramesById: Record<string, RetainedObservationEvidence>;
  context: NodeExecutionContext;
}): Promise<{
  result: ResolvedPendingCallResult;
  stepProducedReferentFrameId?: string;
  bridgeRecord?: Record<string, unknown>;
}> {
  const {
    item, state, collector, priorStepFrameId, lastMotionCompletedAt,
    loopInspectedTrackIds, loopObstructedSectors, observedFramesById, context,
  } = params;
  const execution = context.graphExecution;
  const latestObservation = collector.getLatestObservation();
  const extraResults: Array<Record<string, unknown>> = [];
  let workVisualFrame: EnvironmentVisualFrame | null = null;
  let rejectedStaleVisual: { id?: string; observedAt: string; ageMs: number } | null = null;
  const wallNowMs = Date.now();
  const motionMs = lastMotionCompletedAt ? Date.parse(lastMotionCompletedAt) : NaN;

  for (const eid of [item.effectId, ...(item.extraEffectIds ?? [])]) {
    if (!eid) continue;
    const rec = collector.workResultByEffectId.get(eid);
    if (rec?.state === 'completed' && isRecord(rec.result)) {
      extraResults.push(rec.result);
      if (!workVisualFrame && isRecord(rec.result.visual)) {
        const vis = rec.result.visual as unknown as EnvironmentVisualFrame;
        const visTsMs = typeof vis.timestamp === 'string' ? Date.parse(vis.timestamp) : NaN;
        const receiptNowMs = collector.workReceiptAtByEffectId.get(eid) ?? wallNowMs;
        let pairedPerceptionInvalid = false;
        if (isRecord(rec.result.vision) && isRecord(rec.result.vision.perception)) {
          try {
            const norm = normalizeEnvironmentPerception(rec.result.vision.perception);
            pairedPerceptionInvalid = receiptNowMs >= Date.parse(norm.expiresAt);
          } catch {
            pairedPerceptionInvalid = true;
          }
        }
        const syntheticFutureClock = Number.isFinite(motionMs) && motionMs > receiptNowMs;
        const effectiveNowMs = syntheticFutureClock && Number.isFinite(visTsMs) && visTsMs >= motionMs - 50 && visTsMs <= motionMs + 30_000
          ? visTsMs
          : receiptNowMs;
        const effectiveLastMotionAt = syntheticFutureClock && item.args.inspect_frame !== true
          ? null
          : lastMotionCompletedAt;
        if (
          !pairedPerceptionInvalid
          && isFreshObservationVisualFrame(vis, {
            nowMs: effectiveNowMs,
            lastMotionCompletedAt: effectiveLastMotionAt,
          })
        ) {
          workVisualFrame = vis;
        } else if (typeof vis.timestamp === 'string' && Number.isFinite(visTsMs)) {
          rejectedStaleVisual ??= {
            ...(typeof vis.id === 'string' ? { id: vis.id } : {}),
            observedAt: vis.timestamp,
            ageMs: Math.max(0, Math.round(receiptNowMs - visTsMs)),
          };
        }
      }
    }
  }

  const fb = item.actionId ? collector.feedbackByActionId.get(item.actionId) : undefined;
  let frame = (item.actionId ? collector.capturedFramesByActionId.get(item.actionId) : undefined)
    ?? workVisualFrame
    ?? item.immediateFrame
    ?? null;
  if (!frame && item.kind === 'visual_read' && item.args.inspect_frame === true) {
    const freshObsFrame = [latestObservation?.visual, ...(latestObservation?.visuals ?? [])].find(
      candidate => isFreshObservationVisualFrame(candidate, { lastMotionCompletedAt }),
    );
    if (freshObsFrame) frame = freshObsFrame;
  }
  if (frame?.id) {
    collector.setLastFrameId(frame.id);
    if (typeof frame.dataUrl === 'string' && frame.dataUrl.length > 0) {
      execution?.recordFrames?.([frame]);
    }
  }
  const requestedPoints = parseImagePointQueries(item.args.points);
  const explicitTrackId = typeof item.args.mark_inspected_track_id === 'string'
    ? item.args.mark_inspected_track_id.trim()
    : '';
  const missingCapturedFrame = Boolean(
    item.kind === 'capture_photo' && item.actionId && collector.missingCaptureFrameActionIds.has(item.actionId) && !frame,
  );
  const senseSummary = summarizeSenseDelta(
    item.sessionId || state.sessionId,
    missingCapturedFrame ? null : frame,
    extraResults,
    fb,
    requestedPoints,
    {
      priorInspectedTrackIds: [...loopInspectedTrackIds],
      priorObstructedSectors: [...loopObstructedSectors],
      explicitTrackId,
      inspectedFrame: item.args.inspect_frame === true || item.args.capture_photo === true,
      capturedPhoto: item.kind === 'capture_photo',
      lastMotionCompletedAt,
      missingCapturedFrame,
      fallbackObservation: latestObservation,
      rejectedStaleVisual,
      includeCuriosity: item.includeCuriosity === true || item.args.curiosity_sectors === true || state.origin === 'autonomy',
    },
  );
  const delta = senseSummary.delta;
  for (const tid of senseSummary.allInspectedTrackIds) loopInspectedTrackIds.add(tid);

  const targetSenseSessionId = item.sessionId || state.sessionId;
  if (execution && senseSummary.unforwardedTrackIds.length > 0 && targetSenseSessionId) {
    execution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-mark-inspected:${targetSenseSessionId}`,
        executionScope: 'independent',
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: {
          sessionId: targetSenseSessionId,
          vision: { operation: 'markInspected', trackIds: senseSummary.unforwardedTrackIds },
        },
      },
    });
  }
  if (frame?.dataUrl && priorStepFrameId && priorStepFrameId !== frame.id && typeof execution?.frame === 'function') {
    const priorFrame = execution.frame(priorStepFrameId);
    if (priorFrame?.dataUrl && validEnvironmentJpegDataUrl(priorFrame.dataUrl)) {
      const visualChange = await computeVisualFrameChange(priorFrame.dataUrl, frame.dataUrl);
      if (visualChange) {
        delta.visual_change_mad = visualChange.visual_change_mad;
        delta.visual_change_ncc = visualChange.visual_change_ncc;
      }
    }
  }
  const senseFrameId = typeof delta.frame_id === 'string' && delta.frame_id ? delta.frame_id : (frame?.id ?? null);
  if (!missingCapturedFrame && !frame && senseFrameId) {
    const matchedObsFrame = [latestObservation?.visual, ...(latestObservation?.visuals ?? [])].find(
      f => f && f.id === senseFrameId && typeof f.dataUrl === 'string' && f.dataUrl.length > 0 && validEnvironmentJpegDataUrl(f.dataUrl),
    );
    if (matchedObsFrame) {
      collector.setLastFrameId(matchedObsFrame.id);
      execution?.recordFrames?.([matchedObsFrame]);
    }
  }
  let stepProducedReferentFrameId: string | undefined;
  const retainedSenseFrame = senseFrameId && typeof execution?.frame === 'function'
    ? (execution.frame(senseFrameId) ?? frame)
    : frame;
  if (retainedSenseFrame?.id && validEnvironmentJpegDataUrl(retainedSenseFrame.dataUrl)) {
    const senseEv = buildSenseEvidence(
      item.sessionId || state.sessionId,
      retainedSenseFrame,
      item.kind === 'capture_photo',
      extraResults,
    );
    if (isSafeObjectKey(retainedSenseFrame.id)) {
      observedFramesById[retainedSenseFrame.id] = senseEv;
    }
    if (item.attachImage || senseEv.detections.length > 0) {
      stepProducedReferentFrameId = retainedSenseFrame.id;
    }
  }
  const bridgeRecord = item.requestedAction
    ? {
        requestedActions: [item.requestedAction],
        commands: [{ id: item.actionId ?? '' }],
        status: fb?.type ?? String(delta.status),
      }
    : undefined;
  return {
    result: {
      delta,
      imageFrame: item.attachImage ? frame : null,
      status: String(delta.status),
    },
    stepProducedReferentFrameId,
    bridgeRecord,
  };
}
