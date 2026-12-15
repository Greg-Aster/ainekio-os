import type { EnvironmentObservation, EnvironmentNormalizedBox, EnvironmentVisualFrame } from './types.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type PersonIdentityEstimate =
  | { trackId: string; state: 'unknown' }
  | { trackId: string; state: 'face_match'; personId: string; name: string; faceAgeMs: number; similarity: number }
  | { trackId: string; state: 'tracked'; personId: string; name: string; faceAgeMs: number };

/** Recognition estimates tied to one host-received frame, not physical proof. */
export interface EnvironmentPerception {
  version: 1;
  robotId: string;
  epoch: number;
  gatewayInstance: string;
  frameCounter: number;
  timeBasis: 'gateway_receipt';
  observedAt: string;
  expiresAt: string;
  backend: string;
  model: string;
  queryId?: string;
  summary: string;
  objects: Array<{ label: string; score?: number; box?: EnvironmentNormalizedBox; trackId?: string; identity?: PersonIdentityEstimate }>;
  uncertainties: string[];
}

/** Model-visible frame provenance and recognition; pixels remain image content parts. */
export function projectEnvironmentVisualFrame(frame: EnvironmentVisualFrame) {
  return {
    id: frame.id, timestamp: frame.timestamp, source: frame.source,
    mimeType: frame.mimeType, width: frame.width, height: frame.height,
    cameraFrame: frame.metadata ? {
      robotId: frame.metadata.robotId, gatewayInstance: frame.metadata.gatewayInstance,
      epoch: frame.metadata.epoch, counter: frame.metadata.counter,
    } : undefined,
    actionId: frame.metadata?.actionId,
    correlationId: frame.metadata?.correlationId,
    recognition: frame.metadata?.recognition,
  };
}

/** Associate recognition with supplied image bytes by full camera identity. */
export function recognitionImageAssociation(
  source: Record<string, unknown> | null,
  frames: Array<{ id: string; metadata?: Record<string, unknown> }>,
) {
  const matchingVisualFrameIds = source ? frames.filter(frame => frame.metadata
    && ['robotId', 'gatewayInstance', 'epoch', 'counter'].every(key => source[key] !== undefined
      && source[key] === frame.metadata![key])).map(frame => frame.id) : [];
  return { matchingVisualFrameIds,
    imageAssociation: matchingVisualFrameIds.length ? 'exact_frame' : frames.length ? 'different_frame' : 'no_image' };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, limit: number | null, empty = false): string {
  if (typeof value !== 'string' || (limit !== null && value.length > limit) || (!empty && !value.trim())) {
    throw new Error(`${label} requires bounded text`);
  }
  return value.trim();
}

function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} is outside its integer range`);
  }
  return value;
}

function unit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('recognition score and coordinates must be finite numbers from 0 to 1');
  }
  return value;
}

function personIdentity(value: unknown): PersonIdentityEstimate {
  const item = record(value, 'person identity');
  const state = item.state;
  if (!['unknown', 'face_match', 'tracked'].includes(state as string)) throw new Error('unsupported identity estimate state');
  const fields = state === 'unknown' ? ['trackId', 'state'] : ['trackId', 'state', 'personId', 'name', 'faceAgeMs'];
  if (state === 'face_match') fields.push('similarity');
  if (Object.keys(item).length !== fields.length || Object.keys(item).some(key => !fields.includes(key))) {
    throw new Error('identity fields do not match its evidence state');
  }
  const trackId = text(item.trackId, 'track id', 80);
  if (state === 'unknown') return { trackId, state };
  const faceAgeMs = item.faceAgeMs;
  if (typeof faceAgeMs !== 'number' || !Number.isFinite(faceAgeMs) || faceAgeMs < 0 || faceAgeMs > 3000
      || (state === 'face_match' && faceAgeMs !== 0)) throw new Error('invalid face evidence age');
  const common = { trackId, personId: text(item.personId, 'person id', 80), name: text(item.name, 'person name', 80), faceAgeMs };
  if (state === 'tracked') return { ...common, state };
  const similarity = item.similarity;
  if (typeof similarity !== 'number' || !Number.isFinite(similarity) || similarity < -1 || similarity > 1) {
    throw new Error('invalid face cosine similarity');
  }
  return { ...common, state: 'face_match', similarity };
}

export function normalizeEnvironmentPerception(value: unknown): EnvironmentPerception {
  const item = record(value, 'perception');
  const fields = ['version', 'robotId', 'epoch', 'gatewayInstance', 'frameCounter', 'timeBasis',
    'observedAt', 'expiresAt', 'backend', 'model', 'summary', 'objects', 'uncertainties'];
  if (fields.some(key => !Object.hasOwn(item, key)) || Object.keys(item).some(key => !fields.includes(key) && key !== 'queryId')
    || item.version !== 1 || item.timeBasis !== 'gateway_receipt') {
    throw new Error('unsupported perception contract');
  }
  const observedAt = Date.parse(text(item.observedAt, 'observedAt', 64));
  const expiresAt = Date.parse(text(item.expiresAt, 'expiresAt', 64));
  if (!Number.isFinite(observedAt) || !Number.isFinite(expiresAt)
    || expiresAt <= observedAt || expiresAt - observedAt > 30_000) {
    throw new Error('perception requires a receipt-based validity window of at most 30 seconds');
  }
  if (!Array.isArray(item.objects) || item.objects.length > 32
    || !Array.isArray(item.uncertainties) || item.uncertainties.length > 8) {
    throw new Error('perception lists exceed their limits');
  }
  const objects = item.objects.map(value => {
    const object = record(value, 'recognized object');
    if (Object.keys(object).some(key => !['label', 'score', 'box', 'identity', 'trackId'].includes(key))) {
      throw new Error('recognized object contains unsupported fields');
    }
    const label = text(object.label, 'object label', null);
    let box: EnvironmentNormalizedBox | undefined;
    if (object.box !== undefined) {
      const bounds = record(object.box, 'object box');
      if (Object.keys(bounds).length !== 4 || Object.keys(bounds).some(key => !['x', 'y', 'width', 'height'].includes(key))) {
        throw new Error('object box requires normalized x, y, width and height');
      }
      box = { x: unit(bounds.x), y: unit(bounds.y), width: unit(bounds.width), height: unit(bounds.height) };
      if (box.width <= 0 || box.height <= 0 || box.x + box.width > 1.000001 || box.y + box.height > 1.000001) {
        throw new Error('object box must have visible area within the frame');
      }
    }
    const identity = object.identity === undefined ? undefined : personIdentity(object.identity);
    if (identity && (label !== 'person' || !box)) throw new Error('identity requires a localized person');
    return { label, ...(object.score !== undefined ? { score: unit(object.score) } : {}), ...(box ? { box } : {}),
      ...(object.trackId !== undefined ? { trackId: text(object.trackId, 'track id', 80) } : {}),
      ...(identity ? { identity } : {}) };
  });
  const robotId = text(item.robotId, 'robotId', 160);
  if (UNSAFE_KEYS.has(robotId)) {
    throw new Error('robotId is invalid');
  }
  return {
    version: 1, timeBasis: 'gateway_receipt', robotId,
    epoch: integer(item.epoch, 'epoch', 1, Number.MAX_SAFE_INTEGER),
    gatewayInstance: text(item.gatewayInstance, 'gatewayInstance', 160),
    frameCounter: integer(item.frameCounter, 'frameCounter', 0, 0xffffffff),
    observedAt: new Date(observedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    backend: text(item.backend, 'backend', 80), model: text(item.model, 'model', 160),
    summary: text(item.summary, 'summary', 1000, true), objects,
    ...(item.queryId !== undefined ? { queryId: text(item.queryId, 'query id', 160) } : {}),
    uncertainties: item.uncertainties.map(value => text(value, 'uncertainty', 240)),
  };
}

/** Camera readiness and control identity come from the adapter, never the model. */
export function retainedEnvironmentPerception(
  observation: EnvironmentObservation | undefined,
  value: unknown = observation?.state?.perception,
  now = Date.now(),
): EnvironmentPerception | null {
  if (value === undefined || value === null) return null;
  const perception = normalizeEnvironmentPerception(value);
  const body = observation?.state?.body as Record<string, unknown> | undefined;
  const gateway = observation?.state?.gateway as { robots?: Record<string, Record<string, unknown>> } | undefined;
  const updates = observation?.state?.activeMovementUpdates as Record<string, unknown> | undefined;
  const robots = gateway?.robots;
  const robot = robots && !UNSAFE_KEYS.has(perception.robotId) && Object.hasOwn(robots, perception.robotId)
    ? robots[perception.robotId]
    : undefined;
  return body?.authenticated === true && body.cameraReady === true && body.robotId === perception.robotId
    && updates?.gatewayInstance === perception.gatewayInstance && robot?.epoch === perception.epoch
    && robot.connection_state === 'online' && Date.parse(perception.observedAt) <= now
    ? perception : null;
}

export function currentEnvironmentPerception(
  observation: EnvironmentObservation | undefined,
  value: unknown = observation?.state?.perception,
  now = Date.now(),
): EnvironmentPerception | null {
  const perception = retainedEnvironmentPerception(observation, value, now);
  return perception && now < Date.parse(perception.expiresAt) ? perception : null;
}

/** Filter the live read view without changing saved observations or their images. */
export function projectCurrentEnvironmentPerception(
  observation: EnvironmentObservation,
  value: unknown = observation.state?.perception,
): EnvironmentObservation {
  if (observation.state?.perception === undefined && (value === undefined || value === null)) return observation;
  const perception = currentEnvironmentPerception(observation, value);
  const state = { ...observation.state };
  delete state.perception;
  if (perception) state.perception = perception;
  return { ...observation, state };
}

function readSpatialCuriosityTrackId(entry: Record<string, unknown>): string {
  if (typeof entry.trackId === 'string' && entry.trackId.trim()) return entry.trackId.trim();
  if (typeof entry.track_id === 'string' && entry.track_id.trim()) return entry.track_id.trim();
  if (typeof entry.id === 'string' && entry.id.startsWith('inspect:')) {
    const suffix = entry.id.slice('inspect:'.length).trim();
    if (suffix) return suffix;
  }
  return '';
}

export interface SenseTrackInspectionParams {
  explicitTrackId?: string;
  pointQueries?: ReadonlyArray<{ label: string; point: readonly [number, number] }>;
  inspectedFrame?: boolean;
  spatialCuriosity?: unknown;
  perception?: EnvironmentPerception | null;
  perceptionFresh?: boolean;
  /** When true, only infer non-explicit tracks that are currently uninspected in spatialCuriosity. */
  onlyUninspectedInCuriosity?: boolean;
}

/**
 * Single authoritative resolver mapping a `sense_environment` inspection
 * (explicit `mark_inspected_track_id`, 2D `points` queries, or direct frame
 * inspection via `inspect_frame` / `capture_photo`) to observed track IDs.
 */
export function resolveInspectedTrackIdsForSense(params: SenseTrackInspectionParams): string[] {
  const resolved: string[] = [];
  const addId = (raw: string | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && !resolved.includes(trimmed)) resolved.push(trimmed);
  };
  if (params.explicitTrackId) {
    addId(params.explicitTrackId);
  }

  const spatial = params.spatialCuriosity && typeof params.spatialCuriosity === 'object' && !Array.isArray(params.spatialCuriosity)
    ? params.spatialCuriosity as Record<string, unknown>
    : null;
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const rawTracked = [
    ...(Array.isArray(spatial?.trackedObjects) ? spatial.trackedObjects : []),
    ...(Array.isArray(spatial?.uninspectedObjects) ? spatial.uninspectedObjects : []),
    ...(Array.isArray(spatial?.affordances)
      ? spatial.affordances.filter(a => isObj(a) && a.kind === 'inspect_object')
      : []),
  ].filter(isObj).filter(item => item.inspected !== true);

  const uninspectedTrackIds = new Set<string>();
  for (const item of rawTracked) {
    const tid = readSpatialCuriosityTrackId(item);
    if (tid) uninspectedTrackIds.add(tid);
  }

  const perceptionObjects = params.perceptionFresh !== false && Array.isArray(params.perception?.objects)
    ? params.perception!.objects
    : [];

  for (const query of params.pointQueries ?? []) {
    const qTrim = query.label.trim();
    const qLower = qTrim.toLowerCase();
    const qTokens = qLower.split(/[^a-z0-9]+/).filter(Boolean);
    const px = query.point[0] / 1000;
    const py = query.point[1] / 1000;
    const perceptionMatchedTrackIds = new Set<string>();
    for (const obj of perceptionObjects) {
      if (!obj.trackId) continue;
      const objLower = obj.label.trim().toLowerCase();
      if (obj.trackId === qTrim || objLower === qLower || (objLower.length >= 3 && qTokens.includes(objLower))) {
        perceptionMatchedTrackIds.add(obj.trackId);
        continue;
      }
      if (obj.box && Number.isFinite(obj.box.x) && Number.isFinite(obj.box.y)) {
        const pad = 0.04;
        if (
          px >= obj.box.x - pad
          && px <= obj.box.x + obj.box.width + pad
          && py >= obj.box.y - pad
          && py <= obj.box.y + obj.box.height + pad
        ) {
          perceptionMatchedTrackIds.add(obj.trackId);
        }
      }
    }
    for (const item of rawTracked) {
      const tid = readSpatialCuriosityTrackId(item);
      if (!tid) continue;
      const rawLabel = typeof item.label === 'string'
        ? item.label
        : (typeof item.target === 'string' ? item.target : '');
      const itemLower = rawLabel.trim().toLowerCase();
      if (
        tid === qTrim
        || (itemLower && (itemLower === qLower || (itemLower.length >= 3 && qTokens.includes(itemLower))))
        || perceptionMatchedTrackIds.has(tid)
      ) {
        addId(tid);
      }
    }
    if (!params.onlyUninspectedInCuriosity) {
      for (const tid of perceptionMatchedTrackIds) {
        addId(tid);
      }
    }
  }

  if (params.inspectedFrame === true && perceptionObjects.length > 0) {
    for (const obj of perceptionObjects) {
      const tid = typeof obj.trackId === 'string' ? obj.trackId.trim() : '';
      if (!tid) continue;
      if (!params.onlyUninspectedInCuriosity || uninspectedTrackIds.has(tid)) {
        addId(tid);
      }
    }
  }

  return resolved;
}

/**
 * Pure projection applying `markInspected` track IDs onto a SpatialCuriosity snapshot
 * so cached bridge state and tool deltas immediately reflect completed visual inspection.
 */
export function applyInspectedTracksToSpatialCuriosity(
  spatialCuriosity: unknown,
  trackIds: readonly string[],
): unknown {
  if (!spatialCuriosity || typeof spatialCuriosity !== 'object' || Array.isArray(spatialCuriosity)) {
    return spatialCuriosity;
  }
  const markedSet = new Set(
    trackIds
      .filter((id): id is string => typeof id === 'string')
      .map(id => id.trim())
      .filter(Boolean),
  );
  if (markedSet.size === 0) return spatialCuriosity;

  const rec = spatialCuriosity as Record<string, unknown>;
  const next: Record<string, unknown> = { ...rec };
  if (Array.isArray(rec.trackedObjects)) {
    next.trackedObjects = rec.trackedObjects.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = item as Record<string, unknown>;
      const tid = readSpatialCuriosityTrackId(entry);
      return tid && markedSet.has(tid) ? { ...entry, inspected: true } : item;
    });
  }
  if (Array.isArray(rec.uninspectedObjects)) {
    next.uninspectedObjects = rec.uninspectedObjects.filter(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const tid = readSpatialCuriosityTrackId(item as Record<string, unknown>);
      return !(tid && markedSet.has(tid));
    });
  }
  if (Array.isArray(rec.affordances)) {
    next.affordances = rec.affordances.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = item as Record<string, unknown>;
      const tid = readSpatialCuriosityTrackId(entry);
      if (tid && markedSet.has(tid)) {
        return { ...entry, inspected: true, noveltyScore: 0.15 };
      }
      return item;
    });
  }
  return next;
}
