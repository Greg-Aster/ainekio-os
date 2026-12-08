import { randomUUID } from 'node:crypto';
import { defineNode } from '../types.js';
import {
  getLatestEnvironmentObservation,
  getEnvironmentPerception,
  prepareEnvironmentCommand,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  compactSpatialCuriosity,
  emitConversationLoopActivity,
  evictCompletedGoalImages,
  measuredRobotBatteryVoltage,
  perceptionFrameId,
  wrapSignedYawDeg,
  type EmbodiedTerminalObjective,
  type EmbodiedToolDispatchState,
  type EmbodiedToolLoopState,
  type PendingToolDispatchItem,
  type RetainedObservationEvidence,
} from '../../environment-interface/tool-loop.js';
import {
  applyInspectedTracksToSpatialCuriosity,
  normalizeEnvironmentPerception,
  type EnvironmentPerception,
} from '../../environment-interface/perception.js';
import {
  environmentActionHasEnded,
  type EnvironmentFeedback,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import {
  computeVisualFrameChange,
  parseImagePointQueries,
  projectPointsFromDepthSpatial,
  projectVlmJpegDataUrl,
  type ImagePointQuery,
} from '../../environment-interface/vlm-image.js';
import { summarizeDepthSpatialClearance, type ActiveTaskState } from '../../environment-interface/active-task.js';
import { loadGraphForMode } from '../../graph-streaming.js';
import { requireGraphNodeOutput } from '../../graph-runtime.js';
import { resolveModel, resolveModelForCognitiveMode, type ModelRole } from '../../model-resolver.js';
import {
  recordShortTermGoalOutcomeInForegroundMind,
  resolveObservationRobotId,
} from '../../subconscious-governor/foreground-mind.js';
import type { ProviderContentPart, ProviderMessage } from '../../providers/types.js';
import type { ExecutionEvent, ExecutionObjective } from '../../durable-execution/types.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

function copySafeFrameMap<T>(source: Record<string, T> | undefined): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (source && typeof source === 'object') {
    for (const key of Object.keys(source)) {
      if (isSafeObjectKey(key) && Object.hasOwn(source, key)) {
        out[key] = source[key]!;
      }
    }
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

interface SteeringNotice {
  speaker: string;
  text: string;
  timestamp: string;
  replaceGoal: boolean;
}

interface SubconsciousMotionModulation {
  speedScale: number;
  glanceBearingDeg: number;
  attentiveYield: boolean;
}

interface SubconsciousSteerNotice {
  eventId: string;
  note: string;
  summary: string;
  personName?: string;
  greetedInParallel?: boolean;
  spokenUtterance?: string;
  cueDesireTitle?: string;
  bearingDeg?: number;
  rangeMeters?: number | null;
  motionModulation?: SubconsciousMotionModulation;
  timestamp: string;
}

interface SubconsciousParkNotice {
  eventId: string;
  reason: string;
  nextHint?: string;
  interruptedBy?: string;
  timestamp: string;
}

interface ResumedObjectiveRef {
  objectiveId: string;
  objective?: string;
  completionCriteria?: string;
  nextHint?: string;
}

function extractResumedObjective(context: Record<string, unknown>): ResumedObjectiveRef | null {
  const opCtx = isRecord(context.robotOperatorContext) ? context.robotOperatorContext : null;
  const raw = opCtx && isRecord(opCtx.resumedObjective) ? opCtx.resumedObjective : null;
  const objectiveId = typeof raw?.objectiveId === 'string' ? raw.objectiveId.trim() : '';
  if (!objectiveId) return null;
  return {
    objectiveId,
    ...(typeof raw?.objective === 'string' && raw.objective.trim() ? { objective: raw.objective.trim() } : {}),
    ...(typeof raw?.completionCriteria === 'string' && raw.completionCriteria.trim()
      ? { completionCriteria: raw.completionCriteria.trim() }
      : {}),
    ...(typeof raw?.nextHint === 'string' && raw.nextHint.trim() ? { nextHint: raw.nextHint.trim() } : {}),
  };
}

function collectSurfacedSubconsciousEventIds(messages: readonly ProviderMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== 'tool') continue;
    const rawText = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? (msg.content.find(part => part.type === 'text') as { text?: string } | undefined)?.text ?? ''
        : '';
    if (!rawText.includes('subconscious_observations')) continue;
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      if (Array.isArray(parsed.subconscious_observations)) {
        for (const entry of parsed.subconscious_observations) {
          if (isRecord(entry) && typeof entry.event_id === 'string' && entry.event_id) {
            ids.add(entry.event_id);
          }
        }
      }
    } catch {
      // Ignore non-JSON tool payloads.
    }
  }
  return ids;
}

function extractSubconsciousSteer(event: ExecutionEvent): SubconsciousSteerNotice | null {
  if (event.kind !== 'subconscious_steer') return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const personName = typeof payload.personName === 'string' && payload.personName.trim()
    ? payload.personName.trim()
    : undefined;
  const greetedInParallel = typeof payload.greetedInParallel === 'boolean'
    ? payload.greetedInParallel
    : undefined;
  const spokenUtterance = typeof payload.spokenUtterance === 'string' && payload.spokenUtterance.trim()
    ? payload.spokenUtterance.trim()
    : undefined;
  const cueDesireTitle = typeof payload.cueDesireTitle === 'string' && payload.cueDesireTitle.trim()
    ? payload.cueDesireTitle.trim()
    : undefined;
  const bearingDeg = typeof payload.bearingDeg === 'number' && Number.isFinite(payload.bearingDeg)
    ? Number(payload.bearingDeg.toFixed(1))
    : undefined;
  const rangeMeters = payload.rangeMeters === null
    ? null
    : (typeof payload.rangeMeters === 'number' && Number.isFinite(payload.rangeMeters)
      ? Number(payload.rangeMeters.toFixed(2))
      : undefined);

  const rawMod = isRecord(payload.motionModulation) ? payload.motionModulation : null;
  const motionModulation: SubconsciousMotionModulation | undefined = rawMod
    && typeof rawMod.speedScale === 'number'
    && Number.isFinite(rawMod.speedScale)
    && typeof rawMod.glanceBearingDeg === 'number'
    && Number.isFinite(rawMod.glanceBearingDeg)
    && typeof rawMod.attentiveYield === 'boolean'
    ? {
        speedScale: Number(rawMod.speedScale.toFixed(3)),
        glanceBearingDeg: Number(rawMod.glanceBearingDeg.toFixed(1)),
        attentiveYield: rawMod.attentiveYield,
      }
    : undefined;

  let rawSummary = typeof payload.summary === 'string' ? payload.summary.trim() : '';
  if (!rawSummary) {
    const parts: string[] = [];
    if (personName) {
      const locParts: string[] = [];
      if (bearingDeg !== undefined) locParts.push(`${bearingDeg}°`);
      if (typeof rangeMeters === 'number') locParts.push(`${rangeMeters}m`);
      parts.push(`${personName} observed${locParts.length ? ` at ${locParts.join(' / ')}` : ''} during active step`);
    }
    if (greetedInParallel) {
      parts.push(
        spokenUtterance
          ? `parallel greeting ('${spokenUtterance}') was already spoken aloud`
          : 'parallel social greeting queued via Environment Conversation',
      );
    }
    if (cueDesireTitle) {
      parts.push(`cued desire: "${cueDesireTitle}"`);
    }
    if (!parts.length) return null;
    rawSummary = `${parts.join('; ')}.`;
  }
  const prefix = '[Subconscious observation during step]';
  const note = rawSummary.startsWith(prefix) ? rawSummary : `${prefix} ${rawSummary}`;
  return {
    eventId: event.eventId,
    note,
    summary: rawSummary,
    ...(personName ? { personName } : {}),
    ...(greetedInParallel !== undefined ? { greetedInParallel } : {}),
    ...(spokenUtterance ? { spokenUtterance } : {}),
    ...(cueDesireTitle ? { cueDesireTitle } : {}),
    ...(bearingDeg !== undefined ? { bearingDeg } : {}),
    ...(rangeMeters !== undefined ? { rangeMeters } : {}),
    ...(motionModulation ? { motionModulation } : {}),
    timestamp: typeof event.createdAt === 'number'
      ? new Date(event.createdAt).toISOString()
      : new Date().toISOString(),
  };
}

function extractSubconsciousPark(event: ExecutionEvent): SubconsciousParkNotice | null {
  if (event.kind !== 'subconscious_park') return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const reason = typeof payload.reason === 'string' && payload.reason.trim()
    ? payload.reason.trim()
    : 'Objective parked by Subconscious Governor.';
  const nextHint = typeof payload.nextHint === 'string' && payload.nextHint.trim()
    ? payload.nextHint.trim()
    : undefined;
  const interruptedBy = typeof payload.interruptedBy === 'string' && payload.interruptedBy.trim()
    ? payload.interruptedBy.trim()
    : undefined;
  return {
    eventId: event.eventId,
    reason,
    ...(nextHint ? { nextHint } : {}),
    ...(interruptedBy ? { interruptedBy } : {}),
    timestamp: typeof event.createdAt === 'number'
      ? new Date(event.createdAt).toISOString()
      : new Date().toISOString(),
  };
}

function extractSteering(event: ExecutionEvent): SteeringNotice | null {
  if (event.kind !== 'user_steering') return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const text = typeof payload.userMessage === 'string'
    ? payload.userMessage.trim()
    : isRecord(payload.userMessageEntry) && typeof payload.userMessageEntry.content === 'string'
      ? payload.userMessageEntry.content.trim()
      : '';
  if (!text) return null;
  const replaceGoal = payload.replaceGoal === true || payload.preempt === true;
  return {
    speaker: typeof payload.speaker === 'string' && payload.speaker.trim() ? payload.speaker.trim() : 'user',
    text,
    timestamp: typeof event.createdAt === 'number'
      ? new Date(event.createdAt).toISOString()
      : new Date().toISOString(),
    replaceGoal,
  };
}

function summarizeActiveTaskDelta(
  state: ActiveTaskState,
  sessionId: string,
  motionMode?: string,
): { delta: Record<string, unknown>; feedback?: EnvironmentFeedback; observation?: EnvironmentObservation; motionCompletedAt: string } {
  const obs = state.observation ?? (sessionId ? getLatestEnvironmentObservation(sessionId) ?? undefined : undefined);
  const obsState = isRecord(obs?.state) ? obs.state : {};
  const curiosity = compactSpatialCuriosity(obsState.spatialCuriosity);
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
    : (perception?.objects ?? []).slice(0, 8).map(compactPerceptionObject);

  const status = state.failure || state.identificationError
    ? (state.failure?.type || 'failed')
    : (feedback?.type || (state.done ? 'completed' : 'incomplete'));

  const delta: Record<string, unknown> = {
    status,
    action_id: state.completedActionId ?? state.motionId ?? feedback?.actionId ?? null,
    ...(yawDelta !== undefined ? { yaw_delta_deg: yawDelta } : {}),
    ...(wrappedYaw !== undefined ? { yaw_deg: wrappedYaw } : {}),
    ...(distanceM !== undefined ? { distance_m: distanceM } : {}),
    ...(clearanceM !== undefined ? { clearance_m: clearanceM } : {}),
    ...(typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    ...(stallMask !== undefined ? { stall_mask: stallMask } : {}),
    ...(batteryV !== undefined ? { battery_v: batteryV } : {}),
    ...(perception ? { visible_hits: visibleHits } : {}),
    ...(perception?.observedAt ? { perception_observed_at: perception.observedAt, perception_fresh_after_motion: perceptionFreshAfterMotion } : {}),
    ...(curiosity ? { curiosity } : {}),
    ...(state.failure?.message ? { error: state.failure.message } : {}),
    ...(state.identificationError ? { error: state.identificationError } : {}),
    ...(feedback?.message && !state.failure?.message ? { message: feedback.message } : {}),
  };

  return { delta, feedback, observation: obs, motionCompletedAt };
}

function summarizeSenseDelta(
  sessionId: string,
  capturedFrame: EnvironmentVisualFrame | null,
  workResults: Array<Record<string, unknown>>,
  feedback?: EnvironmentFeedback,
  requestedPoints?: ImagePointQuery[],
): Record<string, unknown> {
  const latestObs = sessionId ? (getLatestEnvironmentObservation(sessionId) ?? null) : null;
  let inlinePerception: EnvironmentPerception | null = null;
  let inlineSpatialCuriosity: Record<string, unknown> | null = null;
  let depthClearanceM: number | undefined;
  let gatewayProjectedPoints: Array<Record<string, unknown>> | undefined;
  const inspectedTrackIds: string[] = [];
  for (const res of workResults) {
    if (isRecord(res.vision)) {
      if (isRecord(res.vision.perception)) {
        try {
          inlinePerception = normalizeEnvironmentPerception(res.vision.perception);
        } catch {
          // Keep null if invalid.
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
          if (typeof tid === 'string' && tid.trim() && !inspectedTrackIds.includes(tid.trim())) {
            inspectedTrackIds.push(tid.trim());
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
  const perception = inlinePerception ?? (sessionId ? getEnvironmentPerception(sessionId) : null);
  const obsState = isRecord(latestObs?.state) ? latestObs.state : {};
  const rawCuriositySource = inlineSpatialCuriosity ?? obsState.spatialCuriosity;
  const effectiveCuriositySource = inspectedTrackIds.length > 0
    ? applyInspectedTracksToSpatialCuriosity(rawCuriositySource, inspectedTrackIds)
    : rawCuriositySource;
  const curiosity = compactSpatialCuriosity(effectiveCuriositySource);
  const measurement = isRecord(obsState.locomotionMeasurement) ? stateMeasurementOrNull(obsState.locomotionMeasurement) : null;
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

  const detections = (perception?.objects ?? []).slice(0, 12).map(compactPerceptionObject);

  let projectedPoints: unknown[] | undefined = gatewayProjectedPoints;
  const gatewayHasAvailablePoint = Boolean(
    gatewayProjectedPoints?.some(entry => entry.available === true),
  );
  if (requestedPoints && requestedPoints.length > 0 && !gatewayHasAvailablePoint) {
    const fallbackPoints = projectPointsFromDepthSpatial(requestedPoints, latestObs);
    if (fallbackPoints.some(entry => entry.available === true) || !gatewayProjectedPoints) {
      projectedPoints = fallbackPoints;
    }
  }

  const frameId = capturedFrame?.id
    ?? (perception ? perceptionFrameId(perception) : (latestObs?.visual?.id ?? latestObs?.visuals?.at(-1)?.id ?? null));
  const failed = feedback && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(feedback.type);
  return {
    status: failed ? feedback.type : 'ok',
    frame_id: frameId,
    ...(perception?.observedAt ? { observed_at: perception.observedAt } : {}),
    ...(yaw !== undefined ? { yaw_deg: yaw } : {}),
    ...(typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    detections,
    ...(inspectedTrackIds.length > 0 ? { inspected: inspectedTrackIds } : {}),
    ...(curiosity ? { curiosity } : {}),
    ...(depthClearanceM !== undefined ? { depth_clearance_m: depthClearanceM } : {}),
    ...(projectedPoints && projectedPoints.length > 0 ? { projected_points: projectedPoints } : {}),
    ...(failed && feedback?.message ? { error: feedback.message } : {}),
  };
}

function stateMeasurementOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function mapExactFrameDetections(perception: EnvironmentPerception): RetainedObservationEvidence['detections'] {
  const out: RetainedObservationEvidence['detections'] = [];
  for (const obj of (perception.objects ?? []).slice(0, 12)) {
    if (!obj.box) continue;
    const matchedId = obj.identity && (obj.identity.state === 'face_match' || obj.identity.state === 'tracked')
      ? obj.identity
      : null;
    out.push({
      label: obj.label,
      score: typeof obj.score === 'number' && Number.isFinite(obj.score) ? Number(obj.score.toFixed(3)) : 0,
      box: {
        x: Number(obj.box.x.toFixed(4)),
        y: Number(obj.box.y.toFixed(4)),
        width: Number(obj.box.width.toFixed(4)),
        height: Number(obj.box.height.toFixed(4)),
      },
      ...(obj.trackId ? { trackId: obj.trackId } : {}),
      ...(matchedId?.name
        ? {
            identity: {
              state: matchedId.state,
              name: matchedId.name,
              ...(matchedId.state === 'face_match' && typeof matchedId.similarity === 'number'
                ? { similarity: Number(matchedId.similarity.toFixed(3)) }
                : {}),
            },
          }
        : {}),
    });
  }
  return out;
}

function extractExactFrameDepth(
  frameId: string,
  workResults: Array<Record<string, unknown>>,
  latestObs: EnvironmentObservation | null,
): RetainedObservationEvidence['depth'] | undefined {
  const candidates: Array<{ pos: Record<string, any>; matchedFrame: boolean }> = [];
  for (const res of workResults) {
    if (!isRecord(res.vision)) continue;
    const visionFrameId = typeof res.vision.frameId === 'string' ? res.vision.frameId : '';
    const pos = isRecord(res.vision.locomotionMeasurement) && isRecord(res.vision.locomotionMeasurement.position)
      ? res.vision.locomotionMeasurement.position as Record<string, any>
      : null;
    if (pos) {
      const posFrameId = typeof pos.frameId === 'string' ? pos.frameId : visionFrameId;
      candidates.push({ pos, matchedFrame: posFrameId === frameId });
    }
  }
  const obsPos = isRecord(latestObs?.state) && isRecord(latestObs.state.locomotionMeasurement) && isRecord(latestObs.state.locomotionMeasurement.position)
    ? latestObs.state.locomotionMeasurement.position as Record<string, any>
    : null;
  if (obsPos && typeof obsPos.frameId === 'string' && obsPos.frameId === frameId) {
    candidates.push({ pos: obsPos, matchedFrame: true });
  }
  const hit = candidates.find(c => c.matchedFrame);
  if (!hit) return undefined;
  const spatial = isRecord(hit.pos.depthSpatial) ? hit.pos.depthSpatial : null;
  const clearance = summarizeDepthSpatialClearance(hit.pos as any);
  if (
    spatial
    && spatial.available === true
    && spatial.rows === 8
    && spatial.columns === 8
    && Array.isArray(spatial.values)
    && Array.isArray(spatial.valid)
    && spatial.values.length >= 64
    && spatial.valid.length >= 64
  ) {
    return {
      rows: 8,
      columns: 8,
      values: spatial.values.slice(0, 64).map((v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : 0)),
      valid: spatial.valid.slice(0, 64).map((v: unknown) => v === true),
      ...(clearance ? { clearanceM: Number(clearance.centerMetres.toFixed(2)) } : {}),
    };
  }
  return clearance ? { rows: 0, columns: 0, values: [], valid: [], clearanceM: Number(clearance.centerMetres.toFixed(2)) } : undefined;
}

function buildSenseEvidence(
  sessionId: string,
  retainedFrame: EnvironmentVisualFrame,
  capturedPhoto: boolean,
  workResults: Array<Record<string, unknown>>,
): RetainedObservationEvidence {
  const latestObs = sessionId ? (getLatestEnvironmentObservation(sessionId) ?? null) : null;
  let exactPerception: EnvironmentPerception | null = null;
  for (const res of workResults) {
    if (isRecord(res.vision) && isRecord(res.vision.perception)) {
      try {
        const norm = normalizeEnvironmentPerception(res.vision.perception);
        if (perceptionFrameId(norm) === retainedFrame.id) {
          exactPerception = norm;
        }
      } catch {
        // Ignore malformed inline perception.
      }
    }
  }
  if (!exactPerception && sessionId) {
    const live = getEnvironmentPerception(sessionId);
    if (live && perceptionFrameId(live) === retainedFrame.id) {
      exactPerception = live;
    }
  }
  if (!exactPerception && isRecord(retainedFrame.metadata) && isRecord(retainedFrame.metadata.recognition)) {
    try {
      const fromMeta = normalizeEnvironmentPerception(retainedFrame.metadata.recognition);
      if (perceptionFrameId(fromMeta) === retainedFrame.id) {
        exactPerception = fromMeta;
      }
    } catch {
      // Ignore malformed frame metadata recognition.
    }
  }
  const detections = exactPerception ? mapExactFrameDetections(exactPerception) : [];
  const depth = extractExactFrameDepth(retainedFrame.id, workResults, latestObs);
  return {
    frameId: retainedFrame.id,
    timestamp: retainedFrame.timestamp || exactPerception?.observedAt || new Date().toISOString(),
    capturedPhoto,
    detections,
    ...(depth ? { depth } : {}),
  };
}

function buildVisualObservationPayload(
  idempotencyKey: string,
  content: string | undefined,
  frameId: string,
  retainedFrame: EnvironmentVisualFrame,
  evidence: RetainedObservationEvidence | undefined,
  detectionStatus: 'candidate' | 'confirmed' | 'detected',
) {
  const detections = (evidence?.detections ?? []).map(det => ({
    ...det,
    status: detectionStatus,
  }));
  return {
    idempotencyKey,
    ...(content ? { content } : {}),
    timestamp: Date.now(),
    observations: [{
      frameId,
      timestamp: evidence?.timestamp || retainedFrame.timestamp || new Date().toISOString(),
      mimeType: retainedFrame.mimeType || 'image/jpeg',
      ...(detections.length > 0 ? { detections } : {}),
      ...(evidence?.depth ? { depth: evidence.depth } : {}),
    }],
  };
}

function resolveServingContextWindow(
  role: string | undefined,
  cognitiveMode: string | undefined,
  username: string | undefined,
): number | null {
  try {
    const resolvedRole = (role || 'persona') as ModelRole;
    const resolved = cognitiveMode
      ? resolveModelForCognitiveMode(cognitiveMode as any, resolvedRole, username)
      : resolveModel(resolvedRole, undefined, username);
    const fromOptions = resolved.options?.contextWindow;
    if (typeof fromOptions === 'number' && Number.isFinite(fromOptions) && fromOptions > 0) {
      return fromOptions;
    }
    const fromMetadata = resolved.metadata?.contextWindow;
    if (typeof fromMetadata === 'number' && Number.isFinite(fromMetadata) && fromMetadata > 0) {
      return fromMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Second half of the Guardrail D1+D2 2-node loop body (`embodied_tool_dispatch` -> `tts-out` -> `embodied_tool_wait`).
 *
 * Waits for any dispatched Coordinator/physical receipts via `waitForEvent()`,
 * drains mid-loop `user_steering` into `role: "tool"` JSON (`live_user_steering`
 * per Guardrail D3), attaches factual duplicate metadata (ZERO Gate-3 breakers),
 * emits honest `prompt_tokens / n_ctx` telemetry (ZERO silent truncation),
 * commits terminal task status to `ExecutionStore`, and drives the explicit
 * `loop: true` back-edge to `reasoning-model`.
 */
export const embodiedToolWaitNode = defineNode({
  id: 'embodied_tool_wait',
  name: 'Embodied Tool Wait',
  category: 'skill',
  description: 'Awaits dispatched tool receipts, drains live user steering without breaking KV cache, appends role:"tool" deltas, commits terminal objective state, and loops or exits.',
  execution: {
    activation: 'required-inputs',
    requiredInputs: ['dispatchState'],
  },
  inputs: [
    { name: 'dispatchState', type: 'object', description: 'Dispatched tool intents and carried loop state from Embodied Tool Dispatch.' },
    { name: 'ttsDelivery', type: 'object', optional: true, description: 'Optional delivery receipt from the visible TTS Output node.' },
    { name: 'ttsQueued', type: 'boolean', optional: true, description: 'Whether the visible TTS Output node queued speech on this step.' },
    { name: 'ttsItemId', type: 'string', optional: true, description: 'Delivery identifier returned by TTS Output.' },
  ],
  outputs: [
    { name: 'messages', type: 'array', description: 'Append-only provider message array for the next reasoning-model loop iteration.' },
    { name: 'loopState', type: 'object', description: 'Carried loop metadata for the next embodied_tool_dispatch iteration.' },
    { name: 'enableThinking', type: 'boolean', description: 'Carried selective thinking flag for loop iterations 2..N (true when escalated via delegatePlanning).' },
    { name: 'hasMoreSteps', type: 'boolean', description: 'True while the native tool loop should continue to another model turn.' },
    { name: 'done', type: 'boolean', description: 'True when the loop has reached a terminal outcome.' },
    { name: 'hasFinalReply', type: 'boolean', description: 'True when done and a non-empty user-visible final reply should be delivered.' },
    { name: 'finalReply', type: 'string', description: 'Final assistant reply text for conversation delivery and Robot Status.' },
    { name: 'deliveryContext', type: 'object', description: 'Explicit context passed to the environment-conversation delivery child workflow.' },
    { name: 'hasVisualObservation', type: 'boolean', description: 'True when this step delivers or updates a reply referring to a retained camera observation.' },
    { name: 'visualObservation', type: 'object', description: 'Exact frame reference and frame-bound detection or depth metadata for Image Output.' },
    { name: 'taskDecision', type: 'object', description: 'Authoritative terminal objective decision for Robot Status Out.' },
    { name: 'observation', type: 'object', description: 'Latest Environment Bridge observation reference for Robot Status Out.' },
    { name: 'bridgeRecord', type: 'object', description: 'Latest robot command summary for Robot Status Out.' },
    { name: 'terminalFeedback', type: 'object', description: 'Latest physical terminal feedback for Robot Status Out.' },
    { name: 'autonomySummary', type: 'string', description: 'Concise autonomous outcome summary for Inner Dialogue logging.' },
    { name: 'telemetry', type: 'object', description: 'Honest prompt_tokens, n_ctx, and KV-cache telemetry (never silently drops context).' },
  ],
  properties: {},
  propertySchemas: {},
  async execute(inputs, context) {
    context.abortSignal?.throwIfAborted();
    const state = structuredClone(inputs.dispatchState) as EmbodiedToolDispatchState;
    const execution = context.graphExecution;
    const messages: ProviderMessage[] = Array.isArray(state.messages) ? state.messages : [];
    const callHistory = state.callHistory ?? {};
    const priorStepFrameId = state.lastFrameId ?? null;
    let lastFrameId = priorStepFrameId;
    let latestObservation: EnvironmentObservation | null = state.sessionId
      ? getLatestEnvironmentObservation(state.sessionId) ?? null
      : null;
    let latestFeedback: EnvironmentFeedback | null = null;
    let latestBridgeRecord: Record<string, unknown> | null = null;
    let terminal: EmbodiedTerminalObjective | null = state.terminal;

    // 1. Seamless escalation from 1-shot specialist ({ delegatePlanning: true }) -> reasoning-model loop
    if (state.escalateToLoop) {
      const nextLoopState: EmbodiedToolLoopState = {
        messages,
        callHistory,
        lastFrameId,
        stepCount: 0,
        sessionId: state.sessionId,
        origin: state.origin,
        instruction: state.instruction,
        supportsImages: state.supportsImages,
        responseMetadata: state.responseMetadata,
        userMessageEntry: state.userMessageEntry,
        modelRole: state.modelRole,
        enableThinking: true,
        spokenConversationParts: state.spokenConversationParts ?? [],
      };
      return {
        messages,
        loopState: nextLoopState,
        enableThinking: true,
        hasMoreSteps: true,
        done: false,
        hasFinalReply: false,
        finalReply: '',
        deliveryContext: null,
        hasVisualObservation: false,
        visualObservation: null,
        taskDecision: null,
        observation: latestObservation,
        bridgeRecord: null,
        terminalFeedback: null,
        autonomySummary: '',
        telemetry: { stepCount: 0, escalatedFromOneShot: true },
      };
    }

    // 2. Collect results for all pending tool items
    const resumedObjective = extractResumedObjective(context as Record<string, unknown>);
    const alreadySurfacedSubconsciousIds = collectSurfacedSubconsciousEventIds(messages);
    const seenSubconsciousEventIds = new Set<string>(alreadySurfacedSubconsciousIds);
    const steeringNotices: SteeringNotice[] = [];
    const subconsciousSteerNotices: SubconsciousSteerNotice[] = [];
    const getSubconsciousPark = (): SubconsciousParkNotice | null => parkedBySubconscious;
    let parkedBySubconscious: SubconsciousParkNotice | null = null;
    let cancelledByUser = false;

    const resultsByCallId = new Map<string, {
      delta: Record<string, unknown>;
      imageFrame?: EnvironmentVisualFrame | null;
      status: string;
    }>();

    // Index pending durable waits (actionIds & work effectIds)
    const pendingActionIds = new Set<string>();
    const pendingCaptureActionIds = new Set<string>();
    const missingCaptureFrameActionIds = new Set<string>();
    const pendingEffectIds = new Set<string>();
    const capturedFramesByActionId = new Map<string, EnvironmentVisualFrame>();
    const feedbackByActionId = new Map<string, EnvironmentFeedback>();
    const workResultByEffectId = new Map<string, Record<string, unknown>>();

    const delivery = isRecord(inputs.ttsDelivery) ? inputs.ttsDelivery : null;
    const ttsRoute = typeof delivery?.route === 'string' ? delivery.route : 'local';
    const ttsAccepted = typeof delivery?.accepted === 'boolean'
      ? delivery.accepted
      : (typeof inputs.ttsQueued === 'boolean' ? inputs.ttsQueued : true);
    const ttsDeliveryId = (typeof inputs.ttsItemId === 'string' && inputs.ttsItemId)
      || (typeof delivery?.deliveryId === 'string' ? delivery.deliveryId : '');
    const ttsReason = typeof delivery?.reason === 'string' && delivery.reason ? delivery.reason : undefined;

    const hasQueuedConversationSpeech = state.pendingItems.some(
      p => p.kind === 'speak_aloud' && p.immediateResult?.queued === true && p.immediateResult?.mode !== 'inner',
    );
    const isSoloSpeechTurn = state.terminal === null
      && hasQueuedConversationSpeech
      && state.pendingItems.every(p => p.toolName === 'speak_aloud');
    const awaitSoloRobotSpeech = Boolean(
      execution
      && isSoloSpeechTurn
      && ttsRoute === 'robot'
      && ttsAccepted
      && ttsDeliveryId,
    );
    const speechActionIds = new Set<string>();
    if (awaitSoloRobotSpeech) {
      pendingEffectIds.add(ttsDeliveryId);
    }

    for (const item of state.pendingItems) {
      if (item.kind === 'environment_action' && item.actionId) {
        pendingActionIds.add(item.actionId);
      } else if (item.kind === 'capture_photo') {
        if (item.actionId) {
          pendingActionIds.add(item.actionId);
          pendingCaptureActionIds.add(item.actionId);
        }
        if (item.extraEffectIds) {
          for (const eid of item.extraEffectIds) pendingEffectIds.add(eid);
        }
      } else if ((item.kind === 'visual_read' || item.kind === 'memory_search') && item.effectId) {
        pendingEffectIds.add(item.effectId);
        if (item.extraEffectIds) {
          for (const eid of item.extraEffectIds) pendingEffectIds.add(eid);
        }
      } else if (item.kind === 'terminal' && item.extraEffectIds) {
        for (const eid of item.extraEffectIds) pendingEffectIds.add(eid);
      }
    }

    const consumeEvent = (event: ExecutionEvent) => {
      const payload = isRecord(event.payload) ? event.payload : {};
      if (event.kind === 'user_cancelled') {
        cancelledByUser = true;
        return;
      }
      if (event.kind === 'user_steering') {
        const notice = extractSteering(event);
        if (notice) steeringNotices.push(notice);
        return;
      }
      if (event.kind === 'subconscious_steer') {
        if (!seenSubconsciousEventIds.has(event.eventId)) {
          seenSubconsciousEventIds.add(event.eventId);
          const steer = extractSubconsciousSteer(event);
          if (steer) subconsciousSteerNotices.push(steer);
        }
        return;
      }
      if (event.kind === 'subconscious_park') {
        if (!seenSubconsciousEventIds.has(event.eventId)) {
          seenSubconsciousEventIds.add(event.eventId);
          const park = extractSubconsciousPark(event);
          if (park) parkedBySubconscious = park;
        }
        return;
      }
      if (event.kind === 'work_result' && typeof payload.effectId === 'string') {
        const effId = payload.effectId;
        if (pendingEffectIds.has(effId)) {
          pendingEffectIds.delete(effId);
          const workRes = isRecord(payload.result) ? payload.result : { state: 'completed' };
          workResultByEffectId.set(effId, workRes);
          if (workRes.state === 'completed' && isRecord(workRes.result) && isRecord(workRes.result.visual)) {
            const vis = workRes.result.visual as unknown as EnvironmentVisualFrame;
            if (typeof vis.id === 'string' && validEnvironmentJpegDataUrl(vis.dataUrl)) {
              execution?.recordFrames?.([vis]);
              lastFrameId = vis.id;
            }
          }
          if (awaitSoloRobotSpeech && effId === ttsDeliveryId && workRes.state === 'completed') {
            const innerRes = isRecord(workRes.result) ? workRes.result : null;
            const actionIds = Array.isArray(innerRes?.actionIds)
              ? innerRes.actionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
              : (typeof innerRes?.actionId === 'string' && innerRes.actionId ? [innerRes.actionId] : []);
            for (const actId of actionIds) {
              speechActionIds.add(actId);
              const existingFb = feedbackByActionId.get(actId);
              if (existingFb) {
                latestFeedback = existingFb;
              } else {
                pendingActionIds.add(actId);
              }
            }
          }
        }
        return;
      }
      if (event.kind === 'observation_received' && event.actionId && pendingCaptureActionIds.has(event.actionId)) {
        const obs = isRecord(payload.environmentObservation)
          ? payload.environmentObservation as unknown as EnvironmentObservation
          : null;
        if (obs) {
          latestObservation = obs;
        }
        const frame = obs
          ? [obs.visual, ...(obs.visuals ?? [])].find(f =>
              f && (!f.metadata?.actionId || f.metadata.actionId === event.actionId),
            )
          : undefined;
        if (frame && validEnvironmentJpegDataUrl(frame.dataUrl)) {
          capturedFramesByActionId.set(event.actionId, frame);
          execution?.recordFrames?.([frame]);
          lastFrameId = frame.id;
        } else {
          missingCaptureFrameActionIds.add(event.actionId);
        }
        pendingCaptureActionIds.delete(event.actionId);
        return;
      }
      if (event.kind === 'physical_result' && event.actionId) {
        const fb = isRecord(payload.feedback) ? payload.feedback as unknown as EnvironmentFeedback : null;
        if (fb && environmentActionHasEnded(fb)) {
          if (pendingActionIds.has(event.actionId)) {
            feedbackByActionId.set(event.actionId, fb);
            latestFeedback = fb;
            pendingActionIds.delete(event.actionId);
            if (['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(fb.type)) {
              pendingCaptureActionIds.delete(event.actionId);
            }
          } else if (awaitSoloRobotSpeech) {
            feedbackByActionId.set(event.actionId, fb);
          }
        }
      }
    };

    // First check any already-recorded events (for replay safety!)
    if (execution && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0)) {
      for (const existing of execution.events()) {
        consumeEvent(existing);
      }
      while (
        !cancelledByUser
        && !parkedBySubconscious
        && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0)
      ) {
        const event = execution.waitForEvent('embodied_tool_result');
        consumeEvent(event);
      }
    }

    let lastMotionCompletedAt: string | null = state.lastMotionCompletedAt ?? null;
    let observedFramesById: Record<string, RetainedObservationEvidence> = copySafeFrameMap(state.observedFramesById);
    let priorReferentFrameId: string | null = state.pendingVisualReferentFrameId ?? null;
    let stepProducedReferentFrameId: string | null = null;

    // Run any pending robot-active-task locomotion programs via callGraph('robot-active-task')
    for (const item of state.pendingItems) {
      if (item.kind !== 'active_task' || !item.activeTaskProgram || !item.activeTaskDecision) continue;
      if (cancelledByUser) {
        resultsByCallId.set(item.toolCallId, {
          delta: { status: 'cancelled', reason: 'Cancelled by user' },
          status: 'cancelled',
        });
        continue;
      }
      const midLoopPark = getSubconsciousPark();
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
      const summary = summarizeActiveTaskDelta(
        activeState,
        item.sessionId || state.sessionId,
        typeof item.args.mode === 'string' ? item.args.mode : undefined,
      );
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
      if (summary.observation) latestObservation = summary.observation;
      if (summary.feedback) latestFeedback = summary.feedback;
      const firstStep = item.activeTaskProgram.steps[0];
      const firstGoal = firstStep?.kind === 'action' ? firstStep.action.locomotionGoal : undefined;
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
          if (!stepProducedReferentFrameId) {
            stepProducedReferentFrameId = fid;
          }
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
          steeringNotices.push({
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

    // Drain any remaining queued user_steering / user_cancelled / subconscious_* events without blocking!
    if (execution) {
      while (execution.pendingEvents().length > 0) {
        const event = execution.waitForEvent('pending_steering');
        consumeEvent(event);
      }
      // Also capture subconscious_steer / subconscious_park events consumed during child robot-active-task waits
      for (const existing of execution.events()) {
        if (existing.kind === 'subconscious_steer' || existing.kind === 'subconscious_park') {
          consumeEvent(existing);
        }
      }
    }

    // If parked by Subconscious Governor while physical motion was in flight, request clean body stop!
    const stopPark = getSubconsciousPark();
    if (execution && stopPark && !cancelledByUser) {
      const inFlightMotionSession = state.pendingItems.find(item =>
        (item.kind === 'environment_action'
          && item.actionId
          && pendingActionIds.has(item.actionId)
          && item.requestedAction
          && ['move', 'requestMotion', 'look'].includes(String(item.requestedAction.type)))
        || (item.kind === 'active_task' && !resultsByCallId.has(item.toolCallId)),
      )?.sessionId || (
        pendingActionIds.size > 0
          && state.pendingItems.some(item =>
            item.kind === 'environment_action'
            && item.requestedAction
            && ['move', 'requestMotion', 'look'].includes(String(item.requestedAction.type)))
          ? state.sessionId
          : ''
      );
      if (inFlightMotionSession) {
        try {
          const preparedStop = prepareEnvironmentCommand(
            { id: randomUUID(), type: 'stop', sessionId: inFlightMotionSession },
            {
              allowedActions: ['stop'],
              sessionId: inFlightMotionSession,
              username: context.username,
              source: 'autonomy',
              correlationId: execution.executionId,
              originatingInstruction: stopPark.reason,
            },
          );
          execution.dispatch({
            kind: 'coordinator_work',
            payload: { ...preparedStop, executionScope: 'independent' },
          });
        } catch {
          // Session may be disconnected or absent in isolated unit tests.
        }
      }
    }

    // Build final deltas for remaining pending items
    for (const item of state.pendingItems) {
      if (resultsByCallId.has(item.toolCallId)) continue;

      if (item.kind === 'speak_aloud') {
        if (item.immediateResult?.queued === false) {
          const delta: Record<string, unknown> = {
            queued: false,
            ...(item.immediateResult.deduplicated ? { deduplicated: true } : {}),
            delivery_id: '',
            ...(typeof item.immediateResult.reason === 'string' && item.immediateResult.reason
              ? { reason: item.immediateResult.reason }
              : {}),
          };
          resultsByCallId.set(item.toolCallId, { delta, status: 'skipped' });
          continue;
        }
        if (item.immediateResult?.mode === 'inner') {
          const delta: Record<string, unknown> = {
            queued: true,
            mode: 'inner',
            delivery_id: '',
            status: 'recorded_inner_dialogue',
          };
          resultsByCallId.set(item.toolCallId, { delta, status: 'recorded_inner_dialogue' });
          continue;
        }
        if (ttsRoute === 'robot') {
          if (!ttsAccepted) {
            const delta: Record<string, unknown> = {
              queued: false,
              route: 'robot',
              delivery_id: ttsDeliveryId,
              status: 'rejected',
              ...(ttsReason ? { reason: ttsReason } : {}),
            };
            resultsByCallId.set(item.toolCallId, { delta, status: 'rejected' });
            continue;
          }
          if (awaitSoloRobotSpeech) {
            if (cancelledByUser) {
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: 'cancelled',
                reason: 'Cancelled by user',
              };
              resultsByCallId.set(item.toolCallId, { delta, status: 'cancelled' });
              continue;
            }
            const workReceipt = workResultByEffectId.get(ttsDeliveryId);
            if (workReceipt && workReceipt.state !== 'completed') {
              const failStatus = typeof workReceipt.state === 'string' ? workReceipt.state : 'failed';
              const errMsg = workReceipt.error ? String(workReceipt.error) : undefined;
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: failStatus,
                ...(errMsg ? { error: errMsg } : {}),
              };
              resultsByCallId.set(item.toolCallId, { delta, status: failStatus });
              continue;
            }
            const failedFb = [...speechActionIds]
              .map(id => feedbackByActionId.get(id))
              .find(fb => fb && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(fb.type));
            if (failedFb) {
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: failedFb.type,
                ...(failedFb.message ? { error: failedFb.message } : {}),
              };
              resultsByCallId.set(item.toolCallId, { delta, status: failedFb.type });
              continue;
            }
            const delta: Record<string, unknown> = {
              queued: true,
              route: 'robot',
              delivery_id: ttsDeliveryId,
              status: 'playback_completed',
            };
            resultsByCallId.set(item.toolCallId, { delta, status: 'playback_completed' });
            continue;
          }
          const delta: Record<string, unknown> = {
            queued: true,
            route: 'robot',
            delivery_id: ttsDeliveryId,
            status: 'admitted_to_robot_speaker',
          };
          resultsByCallId.set(item.toolCallId, { delta, status: 'admitted_to_robot_speaker' });
          continue;
        }
        const delta: Record<string, unknown> = {
          queued: ttsAccepted,
          route: 'local',
          delivery_id: ttsDeliveryId,
          status: ttsAccepted ? 'submitted_to_local_playback' : 'rejected',
          ...(ttsReason ? { reason: ttsReason } : {}),
        };
        resultsByCallId.set(item.toolCallId, { delta, status: String(delta.status) });
        continue;
      }

      if (item.kind === 'immediate' || item.kind === 'terminal' || item.kind === 'background_agent' || item.kind === 'big_brother_tool') {
        const delta = { ...(item.immediateResult ?? { status: 'ok' }) };
        if (item.immediateFrame?.id) {
          lastFrameId = item.immediateFrame.id;
        }
        resultsByCallId.set(item.toolCallId, {
          delta,
          imageFrame: item.attachImage && item.immediateFrame ? item.immediateFrame : null,
          status: String(delta.status ?? (delta.admitted ? 'admitted' : 'ok')),
        });
        continue;
      }

      if (item.kind === 'memory_search') {
        const receipt = item.effectId ? workResultByEffectId.get(item.effectId) : undefined;
        if (receipt?.state === 'completed' && Array.isArray(receipt.result)) {
          const memories = receipt.result.slice(0, 5).map((entry: any) => ({
            id: entry?.item?.id ?? entry?.id ?? null,
            type: entry?.item?.memoryType ?? entry?.item?.type ?? 'memory',
            timestamp: entry?.item?.timestamp ?? null,
            text: typeof entry?.item?.text === 'string' ? entry.item.text : String(entry?.content ?? ''),
            ...(typeof entry?.score === 'number' ? { score: Number(entry.score.toFixed(3)) } : {}),
          }));
          resultsByCallId.set(item.toolCallId, {
            delta: { admitted: true, memories },
            status: 'completed',
          });
        } else {
          resultsByCallId.set(item.toolCallId, {
            delta: { admitted: false, error: receipt?.error ? String(receipt.error) : 'Memory search failed' },
            status: 'failed',
          });
        }
        continue;
      }

      if (item.kind === 'capture_photo' || item.kind === 'visual_read') {
        const extraResults: Array<Record<string, unknown>> = [];
        let workVisualFrame: EnvironmentVisualFrame | null = null;
        for (const eid of [item.effectId, ...(item.extraEffectIds ?? [])]) {
          if (!eid) continue;
          const rec = workResultByEffectId.get(eid);
          if (rec?.state === 'completed' && isRecord(rec.result)) {
            extraResults.push(rec.result);
            if (!workVisualFrame && isRecord(rec.result.visual)) {
              const vis = rec.result.visual as unknown as EnvironmentVisualFrame;
              if (typeof vis.id === 'string' && validEnvironmentJpegDataUrl(vis.dataUrl)) {
                workVisualFrame = vis;
              }
            }
          }
        }
        const fb = item.actionId ? feedbackByActionId.get(item.actionId) : undefined;
        const frame = (item.actionId ? capturedFramesByActionId.get(item.actionId) : undefined)
          ?? workVisualFrame
          ?? item.immediateFrame
          ?? null;
        if (frame?.id) {
          lastFrameId = frame.id;
        }
        const requestedPoints = parseImagePointQueries(item.args.points);
        const missingCapturedFrame = Boolean(
          item.kind === 'capture_photo' && item.actionId && missingCaptureFrameActionIds.has(item.actionId) && !frame,
        );
        const delta: Record<string, unknown> = missingCapturedFrame
          ? {
              ...summarizeSenseDelta(item.sessionId || state.sessionId, null, extraResults, fb, requestedPoints),
              status: 'missing_frame',
              error: 'Correlated camera observation arrived without a valid JPEG frame.',
            }
          : summarizeSenseDelta(item.sessionId || state.sessionId, frame, extraResults, fb, requestedPoints);
        if (
          frame?.dataUrl
          && priorStepFrameId
          && priorStepFrameId !== frame.id
          && typeof execution?.frame === 'function'
        ) {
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
        if (item.requestedAction) {
          latestBridgeRecord = {
            requestedActions: [item.requestedAction],
            commands: [{ id: item.actionId ?? '' }],
            status: fb?.type ?? String(delta.status),
          };
        }
        resultsByCallId.set(item.toolCallId, {
          delta,
          imageFrame: item.attachImage ? frame : null,
          status: String(delta.status),
        });
        continue;
      }

      if (item.kind === 'environment_action') {
        const fb = item.actionId ? feedbackByActionId.get(item.actionId) : undefined;
        const status = fb?.type ?? 'completed';
        if (item.requestedAction && ['requestMotion', 'look', 'move'].includes(String(item.requestedAction.type))) {
          lastMotionCompletedAt = fb?.timestamp ?? new Date().toISOString();
        }
        const fbData = isRecord(fb?.data) ? fb.data : {};
        const delta: Record<string, unknown> = {
          status,
          action_id: item.actionId ?? '',
          applied: status === 'completed',
          ...(fb?.message ? { message: fb.message } : {}),
          ...(fbData.worst_joint_err_deg !== undefined ? { worst_joint_err_deg: fbData.worst_joint_err_deg } : {}),
          ...(fbData.stall_mask !== undefined ? { stall_mask: fbData.stall_mask } : {}),
        };
        if (item.requestedAction) {
          latestBridgeRecord = {
            requestedActions: [item.requestedAction],
            commands: [{ id: item.actionId ?? '' }],
            status,
            ...(fb?.message ? { message: fb.message } : {}),
          };
        }
        resultsByCallId.set(item.toolCallId, { delta, status });
      }
    }

    // 3. Guardrail D3: Partition mid-loop steering into additive (inside role:"tool") vs goal-replacing (role:"user" + image eviction)
    const additiveSteering = steeringNotices.filter(s => !s.replaceGoal);
    const goalReplacingSteering = steeringNotices.filter(s => s.replaceGoal);

    // 4. Append compact role:"tool" deltas (for native tool-loop mode)
    let attachedNewImage = false;
    if (!state.oneShotMode && state.pendingItems.length > 0) {
      const lastToolIdx = state.pendingItems.length - 1;
      for (let i = 0; i < state.pendingItems.length; i += 1) {
        const item = state.pendingItems[i]!;
        const resolved = resultsByCallId.get(item.toolCallId) ?? { delta: { status: 'ok' }, status: 'ok' };
        const enrichedDelta: Record<string, unknown> = {
          ...resolved.delta,
          // Factual duplicate-call annotation ONLY (no Gate-3 3-strike breaker!)
          ...(item.duplicateMeta ? item.duplicateMeta : {}),
          // Guardrail D3: attach additive mid-goal steering on the final tool response of this turn
          ...(i === lastToolIdx && additiveSteering.length > 0
            ? {
                live_user_steering: additiveSteering.map(({ speaker, text, timestamp }) => ({
                  speaker,
                  text,
                  timestamp,
                })),
              }
            : {}),
          // Attach non-blocking subconscious observations collected during this step
          ...(i === lastToolIdx && subconsciousSteerNotices.length > 0
            ? {
                subconscious_observations: subconsciousSteerNotices.map(notice => ({
                  event_id: notice.eventId,
                  note: notice.note,
                  ...(notice.personName ? { personName: notice.personName } : {}),
                  ...(notice.greetedInParallel !== undefined ? { greetedInParallel: notice.greetedInParallel } : {}),
                  ...(notice.spokenUtterance ? { spokenUtterance: notice.spokenUtterance } : {}),
                  ...(notice.cueDesireTitle ? { cueDesireTitle: notice.cueDesireTitle } : {}),
                  ...(notice.bearingDeg !== undefined ? { bearingDeg: notice.bearingDeg } : {}),
                  ...(notice.rangeMeters !== undefined ? { rangeMeters: notice.rangeMeters } : {}),
                  ...(notice.motionModulation ? { motionModulation: notice.motionModulation } : {}),
                  timestamp: notice.timestamp,
                })),
              }
            : {}),
        };

        // Update factual duplicate history
        callHistory[item.canonicalKey] = {
          callId: item.toolCallId,
          status: resolved.status,
          frameId: typeof enrichedDelta.frame_id === 'string' ? enrichedDelta.frame_id : lastFrameId,
        };

        const frame = resolved.imageFrame;
        const canAttachJpeg = Boolean(
          state.supportsImages && frame?.dataUrl && validEnvironmentJpegDataUrl(frame.dataUrl),
        );
        if (canAttachJpeg) attachedNewImage = true;
        const vlmDataUrl = canAttachJpeg ? await projectVlmJpegDataUrl(frame!.dataUrl!) : '';
        const content: string | ProviderContentPart[] = canAttachJpeg
          ? [
              { type: 'text', text: JSON.stringify(enrichedDelta) },
              { type: 'image_url', image_url: { url: vlmDataUrl } },
            ]
          : JSON.stringify(enrichedDelta);

        messages.push({
          role: 'tool',
          tool_call_id: item.toolCallId,
          content,
        });
      }
    }

    // Handle goal-replacing interruption: evict old raw base64 images & append new role:"user" turn!
    let nextMessages = messages;
    if (goalReplacingSteering.length > 0 && !cancelledByUser) {
      nextMessages = evictCompletedGoalImages(messages);
      observedFramesById = Object.create(null);
      priorReferentFrameId = null;
      stepProducedReferentFrameId = null;
      const combined = goalReplacingSteering.map(s => s.text).join('\n');
      nextMessages.push({
        role: 'user',
        content: JSON.stringify({
          origin: 'human',
          goal_replacement: true,
          request: combined,
          timestamp: goalReplacingSteering.at(-1)!.timestamp,
        }),
      });
      // A goal replacement cancels any pending terminal exit from the superseded turn so the model re-evaluates!
      terminal = null;
    }

    const finalPark = getSubconsciousPark();
    if (cancelledByUser) {
      terminal = {
        status: 'cancelled',
        summary: 'Execution cancelled by user.',
      };
    } else if (finalPark) {
      terminal = {
        status: 'parked',
        summary: finalPark.reason,
        ...(finalPark.nextHint ? { next_hint: finalPark.nextHint } : {}),
      };
    }

    // 5. Honest prompt_tokens / n_ctx telemetry (ZERO silent compaction or dropping!)
    const promptTokens = state.timings
      ? (state.timings.cacheN ?? 0) + (state.timings.promptN ?? 0)
      : null;
    const nCtx = state.timings
      ? resolveServingContextWindow(state.modelRole, context.cognitiveMode, context.username)
      : null;
    const telemetry = {
      stepCount: state.stepCount,
      promptTokens,
      nCtx,
      ...(promptTokens !== null && nCtx && nCtx > 0
        ? { contextUtilization: Number((promptTokens / nCtx).toFixed(4)) }
        : {}),
      cacheN: state.timings?.cacheN ?? null,
      promptN: state.timings?.promptN ?? null,
      promptMs: state.timings?.promptMs ?? null,
      predictedN: state.timings?.predictedN ?? null,
      predictedMs: state.timings?.predictedMs ?? null,
    };

    // 6. Terminal vs. Continue decision (NO Gate-3 maxSteps cap!)
    const nextEnableThinking = Boolean(state.enableThinking);
    const inReplyTo = state.userMessageEntry?.role === 'user' && isRecord(state.userMessageEntry.meta)
      ? state.userMessageEntry.meta.idempotencyKey
      : undefined;
    const isTerminal = Boolean(terminal) || state.oneShotMode;
    if (!isTerminal) {
      const inProgressPrev = typeof execution?.task === 'function' ? execution.task() : null;
      if (execution && typeof execution.recordTask === 'function' && (resumedObjective || inProgressPrev)) {
        const now = new Date().toISOString();
        const resolvedObjectiveText = inProgressPrev?.desireId
          ? inProgressPrev.objective
          : (resumedObjective?.objective || inProgressPrev?.objective || state.instruction || 'Active embodied objective');
        const resolvedCriteria = inProgressPrev?.desireId
          ? inProgressPrev.completionCriteria
          : (resumedObjective?.completionCriteria || inProgressPrev?.completionCriteria || resolvedObjectiveText);
        execution.recordTask({
          ...(inProgressPrev ?? {}),
          objectiveId: resumedObjective?.objectiveId ?? inProgressPrev!.objectiveId,
          executionId: execution.executionId,
          objective: resolvedObjectiveText,
          completionCriteria: resolvedCriteria,
          instruction: inProgressPrev?.instruction ?? (state.instruction || resolvedObjectiveText),
          source: inProgressPrev?.source ?? (state.origin === 'human' ? 'user' : 'autonomy'),
          decision: {
            outcome: 'continue',
            reason: `Continuing step ${state.stepCount}`,
            objectiveComplete: false,
            ...(resumedObjective?.nextHint ? { nextInstruction: resumedObjective.nextHint } : {}),
          },
          selectedAction: (latestBridgeRecord?.requestedActions as any)?.[0] ?? inProgressPrev?.selectedAction ?? null,
          actionId: (latestBridgeRecord?.commands as any)?.[0]?.id ?? inProgressPrev?.actionId ?? '',
          actionStatus: latestFeedback?.type ?? String(latestBridgeRecord?.status ?? 'active'),
          feedback: latestFeedback
            ? {
                type: latestFeedback.type,
                actionId: latestFeedback.actionId ?? '',
                message: latestFeedback.message,
                observedAt: latestFeedback.timestamp || now,
              }
            : inProgressPrev?.feedback ?? null,
          baselineFrame: inProgressPrev?.baselineFrame ?? null,
          updatedAt: now,
        });
      }
      const stepSpeechText = (state.stepSpeechText ?? '').trim();
      const stepDeliveryKey = state.stepDeliveryKey
        || (stepSpeechText && execution ? `${execution.executionId}:step:${state.stepCount}:assistant` : undefined);
      const hasMidLoopReply = stepSpeechText.length > 0;
      const midLoopDeliveryContext = hasMidLoopReply
        ? {
            environmentConversationResponse: stepSpeechText,
            environmentConversationMetadata: {
              ...state.responseMetadata,
              ...(inReplyTo ? { inReplyTo } : {}),
              ...(stepDeliveryKey ? { idempotencyKey: stepDeliveryKey } : {}),
              origin: state.origin,
              loopStep: state.stepCount,
              progressUpdate: true,
            },
            environmentConversationSpeak: false,
          }
        : null;
      const nextDeliveredCount = hasMidLoopReply
        ? (state.spokenConversationParts ?? []).length
        : (state.deliveredConversationCount ?? 0);
      const midLoopRetained = hasMidLoopReply && stepDeliveryKey && priorReferentFrameId && typeof execution?.frame === 'function'
        ? execution.frame(priorReferentFrameId)
        : null;
      const midLoopVisualObservation = midLoopRetained && validEnvironmentJpegDataUrl(midLoopRetained.dataUrl)
        ? buildVisualObservationPayload(
            stepDeliveryKey!,
            stepSpeechText,
            priorReferentFrameId!,
            midLoopRetained,
            isSafeObjectKey(priorReferentFrameId) && Object.hasOwn(observedFramesById, priorReferentFrameId)
              ? observedFramesById[priorReferentFrameId]
              : undefined,
            'candidate',
          )
        : null;
      const nextPendingReferent = midLoopVisualObservation
        ? stepProducedReferentFrameId
        : (stepProducedReferentFrameId ?? priorReferentFrameId);
      const nextLastDeliveredKey = hasMidLoopReply && stepDeliveryKey
        ? stepDeliveryKey
        : state.lastDeliveredKey;
      const nextLoopState: EmbodiedToolLoopState = {
        messages: nextMessages,
        callHistory,
        lastFrameId,
        stepCount: state.stepCount,
        sessionId: state.sessionId,
        origin: state.origin,
        instruction: state.instruction,
        supportsImages: state.supportsImages,
        responseMetadata: state.responseMetadata,
        userMessageEntry: state.userMessageEntry,
        modelRole: state.modelRole,
        enableThinking: nextEnableThinking,
        spokenConversationParts: state.spokenConversationParts ?? [],
        deliveredConversationCount: nextDeliveredCount,
        ...(nextLastDeliveredKey ? { lastDeliveredKey: nextLastDeliveredKey } : {}),
        lastMotionCompletedAt,
        observedFramesById,
        pendingVisualReferentFrameId: nextPendingReferent,
      };
      if (execution) {
        emitConversationLoopActivity(context.username, {
          executionId: execution.executionId,
          ...(typeof context.sessionId === 'string' && context.sessionId ? { chatSessionId: context.sessionId } : {}),
          origin: state.origin,
          active: true,
          step: state.stepCount + 1,
          phase: 'model',
          message: attachedNewImage
            ? `Processing camera image (step ${state.stepCount + 1})…`
            : `Evaluating observations (step ${state.stepCount + 1})…`,
        });
      }
      return {
        messages: nextMessages,
        loopState: nextLoopState,
        enableThinking: nextEnableThinking,
        hasMoreSteps: true,
        done: false,
        hasFinalReply: hasMidLoopReply,
        finalReply: stepSpeechText,
        deliveryContext: midLoopDeliveryContext,
        hasVisualObservation: Boolean(midLoopVisualObservation),
        visualObservation: midLoopVisualObservation,
        taskDecision: null,
        observation: latestObservation,
        bridgeRecord: latestBridgeRecord,
        terminalFeedback: latestFeedback,
        autonomySummary: '',
        telemetry,
      };
    }

    // 7. Sole authoritative task-lifecycle terminator: commit terminal ExecutionObjective to ExecutionStore!
    if (state.oneShotMode) {
      const failedFeedback = latestFeedback
        && ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(latestFeedback.type)
        ? latestFeedback
        : null;
      const failedResultEntry = [...resultsByCallId.values()].find(entry =>
        ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown', 'invalid_arguments', 'incomplete', 'missing_frame'].includes(entry.status),
      );
      if (failedFeedback) {
        terminal = {
          ...(terminal ?? { summary: failedFeedback.message || `Action ${failedFeedback.type}` }),
          status: failedFeedback.type === 'cancelled' ? 'cancelled' : 'failed',
          summary: failedFeedback.message || `Action ${failedFeedback.type}`,
        };
      } else if (failedResultEntry) {
        const failedSummary = typeof failedResultEntry.delta.error === 'string' && failedResultEntry.delta.error
          ? failedResultEntry.delta.error
          : typeof failedResultEntry.delta.reason === 'string' && failedResultEntry.delta.reason
            ? failedResultEntry.delta.reason
            : typeof failedResultEntry.delta.message === 'string' && failedResultEntry.delta.message
              ? failedResultEntry.delta.message
              : `Action ${failedResultEntry.status}`;
        terminal = {
          ...(terminal ?? { summary: failedSummary }),
          status: failedResultEntry.status === 'cancelled' ? 'cancelled' : 'failed',
          summary: failedSummary,
        };
      }
    }
    const effectiveTerminal: EmbodiedTerminalObjective = terminal ?? {
      status: 'completed',
      summary: 'Completed.',
    };
    const explicitFinal = (effectiveTerminal.speak_final ?? '').trim();
    const allSpokenParts = state.spokenConversationParts ?? [];
    const accumulatedSpoken = allSpokenParts.join(' ').trim();
    const finalReply = accumulatedSpoken || explicitFinal;
    const alreadyDelivered = state.deliveredConversationCount ?? 0;
    const undeliveredParts = allSpokenParts.slice(alreadyDelivered);
    const undeliveredReply = undeliveredParts.join(' ').trim()
      || (alreadyDelivered === 0 ? explicitFinal : '');
    const hasFinalReply = undeliveredReply.length > 0;
    const terminalDeliveryKey = hasFinalReply
      ? (state.stepDeliveryKey || (execution ? `${execution.executionId}:step:${state.stepCount}:assistant` : undefined))
      : undefined;
    const mappedOutcome =
      effectiveTerminal.status === 'completed' ? 'complete'
        : effectiveTerminal.status === 'parked' ? 'wait'
          : effectiveTerminal.status === 'await_user' ? 'request_user'
            : effectiveTerminal.status === 'cancelled' ? 'cancel'
              : 'failed';
    const objectiveComplete = effectiveTerminal.status === 'completed';

    const isParkedOutcome = effectiveTerminal.status === 'parked' || effectiveTerminal.status === 'await_user';
    const taskDecision: Record<string, unknown> = {
      objective: resumedObjective?.objective || state.oneShotTaskDecision?.objective || state.instruction || effectiveTerminal.summary,
      completionCriteria: resumedObjective?.completionCriteria || state.oneShotTaskDecision?.completionCriteria || effectiveTerminal.summary,
      outcome: mappedOutcome,
      reason: effectiveTerminal.summary,
      objectiveComplete,
      ...(isParkedOutcome ? { continuationPolicy: 'parked' } : {}),
      ...(effectiveTerminal.evidence_frame_id ? { completionEvidence: effectiveTerminal.evidence_frame_id } : {}),
      ...(effectiveTerminal.next_hint ? { nextInstruction: effectiveTerminal.next_hint } : {}),
    };

    const previousTask = typeof execution?.task === 'function' ? execution.task() : null;
    const hasActionOrGoal = Boolean(
      previousTask
      || resumedObjective
      || state.oneShotMode
      || state.stepCount > 1
      || state.pendingItems.length > 0
      || effectiveTerminal.status !== 'completed',
    );

    if (execution && typeof execution.recordTask === 'function' && hasActionOrGoal) {
      const previous = previousTask;
      const now = new Date().toISOString();
      const nextTask: ExecutionObjective = {
        ...(previous ?? {}),
        objectiveId: resumedObjective?.objectiveId ?? previous?.objectiveId ?? execution.occurrenceId,
        executionId: execution.executionId,
        objective: previous?.desireId ? previous.objective : String(taskDecision.objective),
        completionCriteria: previous?.desireId ? previous.completionCriteria : String(taskDecision.completionCriteria),
        instruction: previous?.instruction ?? (state.instruction || String(taskDecision.objective)),
        source: previous?.source ?? (state.origin === 'human' ? 'user' : 'autonomy'),
        decision: {
          outcome: mappedOutcome,
          reason: effectiveTerminal.summary,
          objectiveComplete,
          ...(isParkedOutcome ? { continuationPolicy: 'parked' } : {}),
          ...(effectiveTerminal.evidence_frame_id ? { completionEvidence: effectiveTerminal.evidence_frame_id } : {}),
          ...(effectiveTerminal.next_hint ? { nextInstruction: effectiveTerminal.next_hint } : {}),
        },
        selectedAction: (latestBridgeRecord?.requestedActions as any)?.[0] ?? previous?.selectedAction ?? null,
        actionId: (latestBridgeRecord?.commands as any)?.[0]?.id ?? previous?.actionId ?? '',
        actionStatus: latestFeedback?.type ?? String(latestBridgeRecord?.status ?? mappedOutcome),
        feedback: latestFeedback
          ? {
              type: latestFeedback.type,
              actionId: latestFeedback.actionId ?? '',
              message: latestFeedback.message,
              observedAt: latestFeedback.timestamp || now,
            }
          : previous?.feedback ?? null,
        baselineFrame: previous?.baselineFrame ?? null,
        updatedAt: now,
      };
      execution.recordTask(nextTask);
      if (
        !isParkedOutcome
        && !nextTask.desireId
        && typeof context.username === 'string'
        && context.username.trim()
        && context.username.trim() !== 'anonymous'
      ) {
        try {
          recordShortTermGoalOutcomeInForegroundMind(context.username.trim(), {
            objectiveId: nextTask.objectiveId,
            executionId: nextTask.executionId,
            objective: nextTask.objective,
            status: effectiveTerminal.status === 'failed' ? 'failed' : 'completed',
            summary: effectiveTerminal.summary,
            sessionId: state.sessionId || null,
            robotId: resolveObservationRobotId(latestObservation),
            completedAt: now,
          });
        } catch {
          // Foreground mind recording is best-effort on locked profiles.
        }
      }
    }

    const deliveryMetadata = {
      ...state.responseMetadata,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(terminalDeliveryKey ? { idempotencyKey: terminalDeliveryKey } : {}),
      origin: state.origin,
      objectiveStatus: effectiveTerminal.status,
    };

    const deliveryContext = hasFinalReply
      ? {
          environmentConversationResponse: undeliveredReply,
          environmentConversationMetadata: deliveryMetadata,
          environmentConversationSpeak: false,
        }
      : null;

    const terminalFrameId = effectiveTerminal.evidence_frame_id
      || stepProducedReferentFrameId
      || priorReferentFrameId
      || null;
    const terminalTargetKey = hasFinalReply
      ? terminalDeliveryKey
      : (effectiveTerminal.evidence_frame_id && state.lastDeliveredKey ? state.lastDeliveredKey : undefined);
    const terminalRetained = terminalFrameId && terminalTargetKey && typeof execution?.frame === 'function'
      ? execution.frame(terminalFrameId)
      : null;
    const terminalDetectionStatus: 'candidate' | 'confirmed' | 'detected' =
      effectiveTerminal.status === 'completed' && Boolean(effectiveTerminal.evidence_frame_id)
        ? 'confirmed'
        : (effectiveTerminal.status === 'parked' || effectiveTerminal.status === 'await_user'
            ? 'candidate'
            : 'detected');
    const terminalVisualObservation = terminalRetained && validEnvironmentJpegDataUrl(terminalRetained.dataUrl)
      ? buildVisualObservationPayload(
          terminalTargetKey!,
          hasFinalReply ? undeliveredReply : undefined,
          terminalFrameId!,
          terminalRetained,
          (isSafeObjectKey(terminalFrameId) && Object.hasOwn(observedFramesById, terminalFrameId)
            ? observedFramesById[terminalFrameId]
            : undefined) ?? buildSenseEvidence(state.sessionId, terminalRetained, false, []),
          terminalDetectionStatus,
        )
      : null;

    const autonomySummary = state.origin === 'autonomy'
      ? `[Autonomy ${effectiveTerminal.status}] ${effectiveTerminal.summary}`
      : '';

    if (execution) {
      emitConversationLoopActivity(context.username, {
        executionId: execution.executionId,
        ...(typeof context.sessionId === 'string' && context.sessionId ? { chatSessionId: context.sessionId } : {}),
        origin: state.origin,
        active: false,
        step: state.stepCount,
        phase: 'terminal',
        status: effectiveTerminal.status,
      });
    }

    return {
      messages: nextMessages,
      loopState: null,
      enableThinking: nextEnableThinking,
      hasMoreSteps: false,
      done: true,
      hasFinalReply,
      finalReply,
      deliveryContext,
      hasVisualObservation: Boolean(terminalVisualObservation),
      visualObservation: terminalVisualObservation,
      taskDecision: hasActionOrGoal ? taskDecision : null,
      observation: latestObservation,
      bridgeRecord: latestBridgeRecord,
      terminalFeedback: latestFeedback,
      autonomySummary,
      telemetry,
    };
  },
});
