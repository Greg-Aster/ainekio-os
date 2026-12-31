import {
  getEnvironmentPerception,
  getLatestEnvironmentObservation,
} from '../../environment-interface/store.js';
import {
  perceptionFrameId,
  type RetainedObservationEvidence,
} from '../../environment-interface/tool-loop.js';
import {
  normalizeEnvironmentPerception,
  type EnvironmentPerception,
} from '../../environment-interface/perception.js';
import type {
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { summarizeDepthSpatialClearance } from '../../environment-interface/active-task.js';
import {
  filterPlausiblePassiveDetections,
  isRecord,
} from './embodied-wait-telemetry.js';

function mapExactFrameDetections(perception: EnvironmentPerception): RetainedObservationEvidence['detections'] {
  const out: RetainedObservationEvidence['detections'] = [];
  for (const obj of filterPlausiblePassiveDetections(perception.objects).slice(0, 12)) {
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

export function buildSenseEvidence(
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
        if (perceptionFrameId(norm) === retainedFrame.id) exactPerception = norm;
      } catch {
        // Ignore malformed inline perception.
      }
    }
  }
  if (!exactPerception && sessionId) {
    const live = getEnvironmentPerception(sessionId);
    if (live && perceptionFrameId(live) === retainedFrame.id) exactPerception = live;
  }
  if (!exactPerception && isRecord(retainedFrame.metadata) && isRecord(retainedFrame.metadata.recognition)) {
    try {
      const fromMeta = normalizeEnvironmentPerception(retainedFrame.metadata.recognition);
      if (perceptionFrameId(fromMeta) === retainedFrame.id) exactPerception = fromMeta;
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

export function buildVisualObservationPayload(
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
