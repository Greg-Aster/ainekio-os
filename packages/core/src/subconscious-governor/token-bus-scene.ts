import { currentEnvironmentPerception, type EnvironmentPerception } from '../environment-interface/perception.js';
import { getEnvironmentPerception } from '../environment-interface/store.js';
import type { EnvironmentNormalizedBox, EnvironmentObservation } from '../environment-interface/types.js';
import type { PersonaCore } from '../auth/identity.js';
import { isImplausibleCompanionAffordanceLabel } from '../types/environment.js';
import {
  DEFAULT_SOCIAL_GREETING_COOLDOWN_MS,
  isPersonGreetedRecently,
} from './foreground-mind.js';
import { getSemanticEmbeddingSync } from './semantic-cache.js';
import {
  MAX_SCENE_ENTITIES,
  SCENE_ENTITY_SCALAR_DIM,
  type ForegroundMindState,
  type SceneEntityToken,
} from './types.js';
import {
  CAMERA_HFOV_DEG,
  ENTITY_TRACK_STALE_MS,
  JUST_APPEARED_WINDOW_MS,
  UNSAFE_KEYS,
  asObj,
  clamp,
  clamp01,
  finiteNum,
  wrapSignedAngleDeg,
  type SessionBusRuntimeState,
} from './token-bus-cache.js';
import { resolveOwnerIdentityHints } from './token-bus-loaders.js';

function estimateHorizontalBearingDegFromBox(
  box?: EnvironmentNormalizedBox | Record<string, unknown> | null,
  hfovDeg = CAMERA_HFOV_DEG,
): number | null {
  if (!box) return null;
  const x = finiteNum(box.x);
  const width = finiteNum(box.width);
  if (x === null || width === null || width <= 0) return null;
  const cx = x + width / 2;
  if (!Number.isFinite(cx)) return null;
  return Number(((0.5 - cx) * hfovDeg).toFixed(2));
}

function estimateRangeMetersFromObject(
  rawObj: Record<string, unknown>,
  box: Record<string, unknown> | null,
  isPerson: boolean,
  trackId: string,
  label: string,
  locoTarget: Record<string, unknown> | null,
  affordances: Array<Record<string, unknown>>,
): number | null {
  const groundRangeObj = asObj(rawObj.groundRange);
  const depthObj = asObj(rawObj.depth);
  const directCandidates = [
    rawObj.rangeMeters,
    rawObj.rangeMetres,
    rawObj.groundRange,
    groundRangeObj?.rangeMeters,
    groundRangeObj?.rangeMetres,
    groundRangeObj?.metres,
    rawObj.depthMeters,
    rawObj.depth,
    depthObj?.rangeMeters,
    depthObj?.rangeMetres,
    depthObj?.clearanceM,
  ];
  for (const candidate of directCandidates) {
    const val = finiteNum(candidate);
    if (val !== null && val > 0) {
      return Number(clamp(val, 0.1, 12.0).toFixed(3));
    }
  }

  if (locoTarget && locoTarget.available !== false) {
    const targetTrack = typeof locoTarget.trackId === 'string' ? locoTarget.trackId : '';
    const targetRange = finiteNum(locoTarget.rangeMetres ?? locoTarget.rangeMeters);
    if (targetRange !== null && targetRange > 0 && targetTrack && targetTrack === trackId) {
      return Number(clamp(targetRange, 0.1, 12.0).toFixed(3));
    }
  }

  for (const aff of affordances) {
    const affRange = finiteNum(aff.rangeMeters ?? aff.rangeMetres);
    if (affRange === null || affRange <= 0) continue;
    const affId = typeof aff.id === 'string' ? aff.id : '';
    const affTarget = typeof aff.target === 'string' ? aff.target : '';
    if ((trackId && affId.includes(trackId)) || (label && affTarget.toLowerCase() === label.toLowerCase())) {
      return Number(clamp(affRange, 0.1, 12.0).toFixed(3));
    }
  }

  const boxHeight = finiteNum(box?.height);
  if (boxHeight !== null && boxHeight > 0.01) {
    const scaleMeters = isPerson ? 0.85 : 0.35;
    const minHeight = isPerson ? 0.08 : 0.05;
    const minRange = isPerson ? 0.35 : 0.25;
    const estimated = clamp(scaleMeters / Math.max(minHeight, boxHeight), minRange, 6.0);
    return Number(estimated.toFixed(3));
  }

  return null;
}

function extractRawPerceptionObjects(
  observation: EnvironmentObservation | null | undefined,
  explicitPerception: EnvironmentPerception | null | undefined,
  sessionId: string | null,
  bodyConnected: boolean,
  nowMs: number,
): Array<Record<string, unknown>> {
  if (!bodyConnected) return [];

  if (explicitPerception && Array.isArray(explicitPerception.objects)) {
    const expiresMs = Date.parse(explicitPerception.expiresAt || '');
    if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
      return explicitPerception.objects.map(o => o as unknown as Record<string, unknown>);
    }
    return [];
  }

  if (observation) {
    try {
      const strict = currentEnvironmentPerception(observation, observation.state?.perception, nowMs);
      if (strict && Array.isArray(strict.objects)) {
        return strict.objects.map(o => o as unknown as Record<string, unknown>);
      }
    } catch {
      // Fallback to direct observation.state.perception inspection for lightweight fixtures
      // or OWLv2/depth-augmented perception payloads.
    }

    const rawPerc = asObj(observation.state?.perception);
    if (rawPerc && Array.isArray(rawPerc.objects)) {
      const bodyRec = asObj(observation.state?.body);
      if (bodyRec?.authenticated === false || bodyRec?.cameraReady === false) {
        return [];
      }
      const expiresMs = typeof rawPerc.expiresAt === 'string' ? Date.parse(rawPerc.expiresAt) : NaN;
      if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
        return rawPerc.objects
          .map(asObj)
          .filter((item): item is Record<string, unknown> => item !== null);
      }
    }
    return [];
  }

  if (sessionId) {
    try {
      const bridgePerc = getEnvironmentPerception(sessionId);
      if (bridgePerc && Array.isArray(bridgePerc.objects)) {
        return bridgePerc.objects.map(o => o as unknown as Record<string, unknown>);
      }
    } catch {
      // Ignore bridge lookup errors.
    }
  }

  return [];
}

export function assembleSceneEntityTokens(params: {
  username: string;
  nowMs: number;
  bodyConnected: boolean;
  observation: EnvironmentObservation | null | undefined;
  explicitPerception: EnvironmentPerception | null | undefined;
  sessionId: string | null;
  persona: PersonaCore | null;
  cachedIdentityHints?: { baseOwnerHints: string[]; baseKnownHints: string[] } | null;
  foregroundMind: ForegroundMindState;
  runtimeState: SessionBusRuntimeState;
  greetingCooldownMs: number;
  triggerEmbeddingWarm: boolean;
}): SceneEntityToken[] {
  const rawObjects = extractRawPerceptionObjects(
    params.observation,
    params.explicitPerception,
    params.sessionId,
    params.bodyConnected,
    params.nowMs,
  );

  // Prune stale tracks older than ENTITY_TRACK_STALE_MS
  for (const [key, track] of params.runtimeState.tracks.entries()) {
    if (params.nowMs - track.lastSeenMs > ENTITY_TRACK_STALE_MS) {
      params.runtimeState.tracks.delete(key);
    }
  }

  if (rawObjects.length === 0) {
    return [];
  }

  const { ownerHints } = resolveOwnerIdentityHints(
    params.username,
    params.persona,
    params.foregroundMind,
    params.cachedIdentityHints,
  );
  const usernameLower = params.username.trim().toLowerCase();

  const st = asObj(params.observation?.state);
  const locoMeas = asObj(st?.locomotionMeasurement);
  const locoTarget = asObj(locoMeas?.target);
  const spatialRec = asObj(st?.spatialCuriosity);
  const trackedObjects = Array.isArray(spatialRec?.trackedObjects)
    ? spatialRec!.trackedObjects
        .map(asObj)
        .filter((x): x is Record<string, unknown> => x !== null && !isImplausibleCompanionAffordanceLabel(x.label) && !isImplausibleCompanionAffordanceLabel(x.target))
    : [];
  const affordances = Array.isArray(spatialRec?.affordances)
    ? spatialRec!.affordances
        .map(asObj)
        .filter((x): x is Record<string, unknown> => x !== null && !isImplausibleCompanionAffordanceLabel(x.target) && !isImplausibleCompanionAffordanceLabel(x.label))
    : [];

  const labelCounts = new Map<string, number>();
  const builtTokens: Array<{ token: SceneEntityToken; sortPriority: number }> = [];

  for (const rawObj of rawObjects) {
    const label = typeof rawObj.label === 'string' && rawObj.label.trim()
      ? rawObj.label.trim()
      : 'object';
    const labelLower = label.toLowerCase();
    const ident = asObj(rawObj.identity);
    const isPerson = labelLower === 'person' || ident !== null;
    if (!isPerson && isImplausibleCompanionAffordanceLabel(labelLower)) continue;

    let personName: string | null = null;
    let relationship: 'owner' | 'known' | 'unknown' | null = null;
    let faceConfidence = 0;

    if (isPerson) {
      const identState = typeof ident?.state === 'string' ? ident.state : 'unknown';
      if (ident && (identState === 'face_match' || identState === 'tracked')) {
        const rawName = typeof ident.name === 'string' ? ident.name.trim() : '';
        const rawPersonId = typeof ident.personId === 'string' ? ident.personId.trim() : '';
        personName = rawName || rawPersonId || null;

        if (identState === 'face_match') {
          faceConfidence = clamp01(finiteNum(ident.similarity) ?? 0.85);
        } else {
          const faceAgeMs = Math.max(0, finiteNum(ident.faceAgeMs) ?? 1_000);
          faceConfidence = clamp01(Math.max(0.55, 0.9 - faceAgeMs / 10_000));
        }

        const nameLower = (personName ?? '').toLowerCase();
        const idLower = rawPersonId.toLowerCase();
        const explicitRel = typeof rawObj.relationship === 'string'
          ? rawObj.relationship
          : typeof ident.relationship === 'string'
            ? ident.relationship
            : '';

        const isOwnerMatch = explicitRel === 'owner'
          || (nameLower.length > 0 && ownerHints.has(nameLower))
          || (idLower.length > 0 && ownerHints.has(idLower))
          || (nameLower.length >= 3 && usernameLower.startsWith(nameLower))
          || (idLower.length >= 3 && usernameLower.startsWith(idLower));

        relationship = isOwnerMatch ? 'owner' : 'known';
      } else {
        relationship = 'unknown';
        faceConfidence = 0;
      }
    }

    const occIdx = labelCounts.get(labelLower) ?? 0;
    labelCounts.set(labelLower, occIdx + 1);

    const rawTrackId = typeof rawObj.trackId === 'string' && rawObj.trackId.trim()
      ? rawObj.trackId.trim()
      : typeof ident?.trackId === 'string' && ident.trackId.trim()
        ? ident.trackId.trim()
        : '';

    const trackId = rawTrackId
      || (personName ? `person:${personName.toLowerCase()}` : occIdx === 0 ? `obj:${labelLower}` : `obj:${labelLower}:${occIdx}`);

    const box = asObj(rawObj.box);
    const explicitBearing = finiteNum(rawObj.bearingDeg ?? rawObj.bearing_deg ?? rawObj.bearingDegrees);
    const bearingDeg = explicitBearing !== null
      ? wrapSignedAngleDeg(explicitBearing)
      : (estimateHorizontalBearingDegFromBox(box) ?? 0);

    const rangeMeters = estimateRangeMetersFromObject(
      rawObj,
      box,
      isPerson,
      trackId,
      label,
      locoTarget,
      affordances,
    );

    const detConfidence = clamp01(
      finiteNum(rawObj.score ?? rawObj.confidence) ?? (faceConfidence > 0 ? faceConfidence : 0.75),
    );
    const boxHeight = clamp01(finiteNum(box?.height) ?? 0);

    // Velocity & appearance tracking in session runtime map
    const prevTrack = params.runtimeState.tracks.get(trackId);
    let relBearingVel = 0;
    let approachVel = 0;
    let firstSeenMs = params.nowMs;

    if (prevTrack) {
      firstSeenMs = prevTrack.firstSeenMs;
      const dtTrackSec = (params.nowMs - prevTrack.lastSeenMs) / 1000;
      if (dtTrackSec > 1e-3) {
        const deltaDeg = wrapSignedAngleDeg(bearingDeg - prevTrack.bearingDeg);
        const radPerSec = ((deltaDeg * Math.PI) / 180) / dtTrackSec;
        relBearingVel = clamp(radPerSec, -1, 1);

        if (rangeMeters !== null && prevTrack.rangeM !== null) {
          // Positive when approaching (`rangeMeters < prevTrack.rangeM`)
          const mps = (prevTrack.rangeM - rangeMeters) / dtTrackSec;
          approachVel = clamp(mps, -1, 1);
        }

        prevTrack.bearingDeg = bearingDeg;
        prevTrack.rangeM = rangeMeters;
        prevTrack.lastSeenMs = params.nowMs;
      }
    } else {
      params.runtimeState.tracks.set(trackId, {
        bearingDeg,
        rangeM: rangeMeters,
        firstSeenMs: params.nowMs,
        lastSeenMs: params.nowMs,
      });
    }

    const ageSeconds = Math.max(0, (params.nowMs - firstSeenMs) / 1000);
    const trackAgeLog = clamp01(Math.log1p(ageSeconds) / Math.log1p(600));

    const greetedRecently = isPerson && personName
      ? isPersonGreetedRecently(
          params.foregroundMind,
          personName,
          params.nowMs,
          params.greetingCooldownMs,
        )
      : false;

    const justAppeared = !greetedRecently && (params.nowMs - firstSeenMs <= JUST_APPEARED_WINDOW_MS);

    const matchedTracked = trackedObjects.find(
      t => (typeof t.trackId === 'string' && t.trackId === trackId)
        || (typeof t.label === 'string' && t.label.toLowerCase() === labelLower),
    );
    const matchedAffordance = affordances.find(
      a => (typeof a.id === 'string' && a.id.includes(trackId))
        || (typeof a.target === 'string' && a.target.toLowerCase() === labelLower),
    );
    const inspected = Boolean(
      rawObj.inspected === true
      || matchedTracked?.inspected === true
      || matchedAffordance?.inspected === true,
    );
    const novelty = finiteNum(rawObj.novelty ?? matchedAffordance?.noveltyScore) !== null
      ? clamp01(finiteNum(rawObj.novelty ?? matchedAffordance?.noveltyScore)!)
      : greetedRecently
        ? 0.15
        : inspected
          ? 0.1
          : clamp01(1 - trackAgeLog * 0.75);

    const bearingRad = (bearingDeg * Math.PI) / 180;
    const scalars = new Float32Array(SCENE_ENTITY_SCALAR_DIM);
    scalars[0] = isPerson ? 1 : 0;
    scalars[1] = relationship === 'owner' ? 1 : 0;
    scalars[2] = relationship === 'owner' || relationship === 'known' ? 1 : 0;
    scalars[3] = faceConfidence;
    scalars[4] = detConfidence;
    scalars[5] = Math.sin(bearingRad);
    scalars[6] = Math.cos(bearingRad);
    scalars[7] = rangeMeters !== null ? clamp01(rangeMeters / 6.0) : 0;
    scalars[8] = boxHeight;
    scalars[9] = relBearingVel;
    scalars[10] = approachVel;
    scalars[11] = trackAgeLog;
    scalars[12] = novelty;
    scalars[13] = justAppeared ? 1 : 0;
    scalars[14] = inspected ? 1 : 0;
    scalars[15] = greetedRecently ? 1 : 0;

    const semanticText = isPerson
      ? personName
        ? `person: ${personName} (${relationship ?? 'known'})`
        : 'person: unknown person'
      : label;

    const semanticEmbedding = getSemanticEmbeddingSync(semanticText, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });

    const sortPriority = (relationship === 'owner' ? 100 : relationship === 'known' ? 80 : isPerson ? 60 : 40)
      + detConfidence * 10
      + (justAppeared ? 5 : 0)
      - (rangeMeters !== null ? Math.min(6, rangeMeters) : 3);

    builtTokens.push({
      sortPriority,
      token: {
        trackId,
        label,
        personName,
        relationship,
        bearingDeg,
        rangeMeters,
        confidence: detConfidence,
        faceConfidence,
        justAppeared,
        greetedRecently,
        semanticText,
        semanticEmbedding,
        scalars,
      },
    });
  }

  builtTokens.sort((a, b) => b.sortPriority - a.sortPriority);
  return builtTokens.slice(0, MAX_SCENE_ENTITIES).map(entry => entry.token);
}

