import { createHash, randomUUID } from 'node:crypto';
import { defineNode } from '../types.js';
import {
  getActiveEnvironmentDepthConsumer,
  getLatestEnvironmentObservation,
  getEnvironmentPerception,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
  summarizeEnvironmentBridgeState,
} from '../../environment-interface/store.js';
import {
  canonicalToolCallKey,
  compactPerceptionObject,
  compactSpatialCuriosity,
  describePendingToolActivity,
  emitConversationLoopActivity,
  perceptionFrameId,
  type EmbodiedTerminalObjective,
  type EmbodiedToolDispatchState,
  type EmbodiedToolLoopState,
  type EmbodiedTurnOrigin,
  type PendingToolDispatchItem,
  type ToolCallHistoryEntry,
} from '../../environment-interface/tool-loop.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import type { EnvironmentPerception } from '../../environment-interface/perception.js';
import {
  buildPointTargetGeometry,
  parseImagePointPair,
  parseImagePointQueries,
  projectPointsFromDepthSpatial,
  type ImagePointQuery,
} from '../../environment-interface/vlm-image.js';
import type {
  EnvironmentAction,
  EnvironmentCapabilities,
  EnvironmentLocomotionGoal,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { summarizeDepthSpatialClearance, type EnvironmentTaskProgram } from '../../environment-interface/active-task.js';
import {
  isPlanningDelegation,
  validateEnvironmentSelectorOutput,
  type EnvironmentTaskDecision,
} from '../../environment-interface/task-selection.js';
import { getAgentCatalogSnapshot } from '../../agent-catalog.js';
import { agentTaskType } from '../../queue/agent-work-catalog.js';
import { loadGraphForMode } from '../../graph-streaming.js';
import { graphContextSnapshot } from '../../durable-execution/graph-contract.js';
import { getUserContext } from '../../context.js';
import { resolveBigBrotherDelegationModel } from '../../model-resolver.js';
import { getUserByUsername, listUsers } from '../../users.js';
import type { ProviderMessage, ProviderTimings, ProviderToolCall } from '../../providers/types.js';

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

const OWNER_ONLY_BACKGROUND_AGENT_IDS = new Set([
  'profile-sync',
  'curator',
  'sleep',
  'sleep-workflow',
  'workflow.sleep',
]);

function isOwnerOnlyBackgroundAgent(agentId: string, risk?: string): boolean {
  if (risk && risk !== 'standard') return true;
  if (OWNER_ONLY_BACKGROUND_AGENT_IDS.has(agentId)) return true;
  if (agentId.startsWith('environment-training-')) return true;
  return false;
}

function authorizeDelegation(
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAutonomousSilence(text: string, origin: EmbodiedTurnOrigin): string {
  const trimmed = text.trim();
  if (origin === 'autonomy' && (!trimmed || /^\[?\s*silent\s*\]?$/i.test(trimmed))) return '';
  return trimmed;
}

function normalizeSpokenComparison(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const MAX_SPEAKABLE_THOUGHT_CHARS = 320;

export function formatSpeakableThought(raw: string, maxChars = MAX_SPEAKABLE_THOUGHT_CHARS): string {
  let cleaned = raw
    .replace(/<\/?think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+>]\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;

  const slice = cleaned.slice(0, maxChars);
  let lastSentenceEnd = -1;
  const sentenceRe = /[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceRe.exec(slice)) !== null) {
    lastSentenceEnd = match.index + 1;
  }
  if (lastSentenceEnd >= Math.min(80, Math.floor(maxChars * 0.4))) {
    return slice.slice(0, lastSentenceEnd).trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cutoff.replace(/[,;:\-]+$/, '').trim()}...`;
}

interface EmbodiedInnerDialogueEntry {
  role: 'reasoning' | 'thought';
  content: string;
  meta: {
    dialogueSource: 'environment-mode';
    step: number;
    origin: EmbodiedTurnOrigin;
  };
}

function buildInnerThoughtOutputs(
  assistantThinking: string,
  innerSpeechParts: string[],
  stepCount: number,
  origin: EmbodiedTurnOrigin,
  hasConversationSpeech: boolean,
): {
  innerEntries: EmbodiedInnerDialogueEntry[];
  hasInnerThoughts: boolean;
  innerSpeechText: string;
} {
  const innerEntries: EmbodiedInnerDialogueEntry[] = [];
  const trimmedThinking = assistantThinking.trim();
  if (trimmedThinking) {
    innerEntries.push({
      role: 'reasoning',
      content: trimmedThinking,
      meta: { dialogueSource: 'environment-mode', step: stepCount, origin },
    });
  }
  for (const text of innerSpeechParts) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    innerEntries.push({
      role: 'thought',
      content: trimmed,
      meta: { dialogueSource: 'environment-mode', step: stepCount, origin },
    });
  }
  // Never emit competing inner TTS on the same step as outward conversation
  // speech: UnifiedQueueManager cancels earlier tts.robot-speech tasks when a
  // second speech task arrives on the same session, which would silence the
  // companion's outward reply. Inner Dialogue Buffer still records all entries.
  const explicitInnerSpeech = innerSpeechParts.join(' ').trim();
  const innerSpeechText = hasConversationSpeech
    ? ''
    : (explicitInnerSpeech || (trimmedThinking ? formatSpeakableThought(trimmedThinking) : ''));
  return {
    innerEntries,
    hasInnerThoughts: innerEntries.length > 0,
    innerSpeechText,
  };
}

function parseToolArgs(raw: string | Record<string, unknown>): { args: Record<string, unknown>; error?: string } {
  if (isRecord(raw)) return { args: raw };
  if (typeof raw !== 'string' || !raw.trim()) return { args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { args: {}, error: 'Tool arguments must be a JSON object' };
    return { args: parsed };
  } catch (error) {
    return { args: {}, error: `Invalid JSON tool arguments: ${(error as Error).message}` };
  }
}

function resolveBodyAvailability(sessionId: string, observation: EnvironmentObservation | null) {
  const bridge = summarizeEnvironmentBridgeState();
  const trimmedSessionId = sessionId.trim();
  const validRequested = trimmedSessionId && bridge.sessions.some(s => s.sessionId === trimmedSessionId)
    ? trimmedSessionId
    : '';
  const targetSessionId = validRequested
    || observation?.sessionId
    || resolveEnvironmentSessionId(trimmedSessionId)
    || '';
  const session = bridge.sessions.find(s => s.sessionId === targetSessionId && s.status === 'connected');
  const effectiveObservation = observation ?? session?.latestObservation ?? getLatestEnvironmentObservation(targetSessionId) ?? null;
  const capabilities: EnvironmentCapabilities | null = effectiveObservation?.capabilities ?? null;
  const body = isRecord(effectiveObservation?.state?.body) ? effectiveObservation.state.body : null;
  const bodyOffline = session?.adapter === 'ainekio-gateway' && body?.authenticated === false;
  return {
    bridgeEnabled: bridge.enabled,
    targetSessionId,
    observation: effectiveObservation,
    capabilities,
    bodyOffline,
  };
}

function checkPhysicalDispatchAvailability(
  bodyInfo: ReturnType<typeof resolveBodyAvailability>,
  hasGraphExecution: boolean,
  requiredAction?: EnvironmentAction['type'],
): { ok: true } | { ok: false; reason: string; error: string } {
  if (!bodyInfo.bridgeEnabled) {
    return { ok: false, reason: 'environment_bridge_disabled', error: 'Environment Bridge is disabled' };
  }
  if (!bodyInfo.targetSessionId) {
    return { ok: false, reason: 'no_connected_environment_adapter', error: 'No connected Environment Bridge session' };
  }
  if (bodyInfo.bodyOffline) {
    return { ok: false, reason: 'robot_body_offline', error: 'Physical robot body is offline' };
  }
  if (!hasGraphExecution) {
    return { ok: false, reason: 'durable_runtime_required', error: 'Durable graph runtime required' };
  }
  if (
    requiredAction
    && bodyInfo.capabilities
    && Array.isArray(bodyInfo.capabilities.actions)
    && !bodyInfo.capabilities.actions.includes(requiredAction)
  ) {
    return {
      ok: false,
      reason: 'capability_unavailable',
      error: `Body does not advertise ${requiredAction} capability`,
    };
  }
  return { ok: true };
}

function safePrepareEnvironmentCommand(
  actionPayload: Partial<EnvironmentAction>,
  options: Parameters<typeof prepareEnvironmentCommand>[1],
): { ok: true; prepared: ReturnType<typeof prepareEnvironmentCommand> } | { ok: false; error: string } {
  try {
    return { ok: true, prepared: prepareEnvironmentCommand(actionPayload, options) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

function normalizeMoveDirection(direction: unknown): 'forward' | 'back' | 'left' | 'right' {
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

function buildMoveActiveTaskProgram(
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
  const speed = typeof args.speed === 'number' && Number.isFinite(args.speed)
    ? Math.max(10, Math.min(200, args.speed))
    : undefined;

  if (mode === 'relative_turn') {
    const rawDegrees = typeof args.degrees === 'number' && Number.isFinite(args.degrees) ? args.degrees : 0;
    const degrees = rawDegrees !== 0
      ? rawDegrees
      : args.direction === 'right' ? -90 : 90;
    const direction: 'left' | 'right' = degrees >= 0 ? 'left' : 'right';
    const locomotionGoal: EnvironmentLocomotionGoal = {
      kind: 'relativeTurn',
      degrees,
      tolerance: 8,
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
      ? perception?.objects.find(obj =>
          obj.trackId === target
          || obj.label.toLowerCase() === target.toLowerCase()
          || (obj.identity && 'name' in obj.identity && typeof obj.identity.name === 'string' && obj.identity.name.toLowerCase() === target.toLowerCase()),
        )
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
            visible_detections: (perception?.objects ?? []).slice(0, 10).map(compactPerceptionObject),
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
          visible_detections: (perception?.objects ?? []).slice(0, 10).map(compactPerceptionObject),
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

function resolveSenseInspectedTrackIds(params: {
  explicitTrackId: string;
  pointQueries: ImagePointQuery[];
  observation: EnvironmentObservation | null;
  perception: EnvironmentPerception | null;
}): string[] {
  const resolved: string[] = [];
  const addId = (raw: string | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && !resolved.includes(trimmed)) resolved.push(trimmed);
  };
  if (params.explicitTrackId) {
    addId(params.explicitTrackId);
  }
  if (params.pointQueries.length === 0) {
    return resolved;
  }
  const obsState = isRecord(params.observation?.state) ? params.observation.state : null;
  const spatial = isRecord(obsState?.spatialCuriosity) ? obsState.spatialCuriosity : null;
  const rawTracked = [
    ...(Array.isArray(spatial?.trackedObjects) ? spatial.trackedObjects : []),
    ...(Array.isArray(spatial?.uninspectedObjects) ? spatial.uninspectedObjects : []),
    ...(Array.isArray(spatial?.affordances)
      ? spatial.affordances.filter(a => isRecord(a) && a.kind === 'inspect_object')
      : []),
  ].filter(isRecord);
  if (rawTracked.length === 0) {
    return resolved;
  }
  const perceptionObjects = Array.isArray(params.perception?.objects) ? params.perception.objects : [];
  for (const query of params.pointQueries) {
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
      if (item.inspected === true) continue;
      const tid = typeof item.trackId === 'string' && item.trackId.trim()
        ? item.trackId.trim()
        : (typeof item.track_id === 'string' && item.track_id.trim() ? item.track_id.trim() : '');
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
  }
  return resolved;
}

function buildImmediateSenseSnapshot(
  sessionId: string,
  observation: EnvironmentObservation | null,
  pointQueries?: ImagePointQuery[],
): Record<string, unknown> {
  const latestObs = (sessionId ? getLatestEnvironmentObservation(sessionId) : null) ?? observation;
  const perception = sessionId ? getEnvironmentPerception(sessionId) : null;
  const state = isRecord(latestObs?.state) ? latestObs.state : {};
  const curiosity = compactSpatialCuriosity(state.spatialCuriosity);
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
  const frameId = perception
    ? perceptionFrameId(perception)
    : (latestObs?.visual?.id ?? latestObs?.visuals?.at(-1)?.id ?? null);
  const detections = (perception?.objects ?? []).slice(0, 12).map(compactPerceptionObject);
  const projectedPoints = pointQueries && pointQueries.length > 0
    ? projectPointsFromDepthSpatial(pointQueries, latestObs)
    : undefined;
  return {
    status: 'ok',
    frame_id: frameId,
    ...(perception?.observedAt ? { observed_at: perception.observedAt } : {}),
    ...(yaw !== undefined ? { yaw_deg: yaw } : {}),
    ...(typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    detections,
    ...(curiosity ? { curiosity } : {}),
    ...(depthClearanceM !== undefined ? { depth_clearance_m: depthClearanceM } : {}),
    ...(projectedPoints ? { projected_points: projectedPoints } : {}),
  };
}

/**
 * First half of the Guardrail D1+D2 2-node loop body (`embodied_tool_dispatch` -> `tts-out` -> `embodied_tool_wait`).
 *
 * Strictly dispatches outbox intents and emits `speechText` on its output port,
 * returning normally so `graph-executor.ts` commits `execution_outbox` and
 * runs `tts-out` immediately on this superstep before `embodied_tool_wait`
 * ever invokes `waitForEvent()`.
 */
export const embodiedToolDispatchNode = defineNode({
  id: 'embodied_tool_dispatch',
  name: 'Embodied Tool Dispatch',
  category: 'skill',
  description: 'Executes native embodied tool calls (or 1-shot fast actions) by dispatching canonical Coordinator intents and emitting speech to the visible TTS Output node.',
  execution: {
    activation: 'any-input',
    requiredInputs: [],
  },
  inputs: [
    { name: 'response', type: 'string', optional: true, description: 'Assistant text returned by the reasoning model.' },
    { name: 'thinking', type: 'string', optional: true, description: 'Verbatim model reasoning_content preserved across intra-goal tool steps.' },
    { name: 'toolCalls', type: 'array', optional: true, description: 'OpenAI-compatible tool_calls returned by the reasoning model.' },
    { name: 'finishReason', type: 'string', optional: true, description: 'Provider finish reason for the latest model turn.' },
    { name: 'timings', type: 'object', optional: true, description: 'Provider KV-cache and token timing telemetry.' },
    { name: 'oneShotResponse', type: 'string', optional: true, description: 'Structured 1-shot action JSON returned by the 0.8B fast specialist.' },
    { name: 'initialMessages', type: 'array', optional: true, description: 'Initial messages[0..1] built once by Loop Context Init.' },
    { name: 'supportsImages', type: 'boolean', optional: true, description: 'Whether the active loop model supports multimodal image_url tool responses.' },
    { name: 'modelRole', type: 'string', optional: true, description: 'Semantic role resolved for the active reasoning loop.' },
    { name: 'enableThinking', type: 'boolean', optional: true, description: 'Initial selective thinking flag from Loop Context Init.' },
    { name: 'loopState', type: 'object', optional: true, description: 'Carried append-only loop state from the previous embodied_tool_wait iteration.' },
    { name: 'observation', type: 'object', optional: true, description: 'Current Environment Bridge observation.' },
    { name: 'sessionId', type: 'string', optional: true, description: 'Target Environment Bridge session ID.' },
    { name: 'instruction', type: 'string', optional: true, description: 'Originating human request or autonomy intention.' },
    { name: 'origin', type: 'string', optional: true, description: 'Turn provenance: human, body_event, or autonomy.' },
    { name: 'responseMetadata', type: 'object', optional: true, description: 'Origin metadata attached to final conversation delivery.' },
    { name: 'userMessageEntry', type: 'message', optional: true, description: 'Admitted user entry identity for reply threading.' },
  ],
  outputs: [
    { name: 'dispatchState', type: 'object', description: 'Committed dispatch handles and loop state passed to Embodied Tool Wait.' },
    { name: 'hasSpeech', type: 'boolean', description: 'True when this step emitted conversation or inner speech for TTS Output.' },
    { name: 'hasConversationSpeech', type: 'boolean', description: 'True when this step emitted outward conversation speech for Conversation TTS Output.' },
    { name: 'hasInnerThoughts', type: 'boolean', description: 'True when this step emitted internal reasoning or inner thoughts for Inner Dialogue Buffer.' },
    { name: 'innerEntries', type: 'array', description: 'Ordered typed inner-dialogue entries for Inner Dialogue Buffer.' },
    { name: 'speechText', type: 'string', description: 'Conversation speech emitted strictly to the visible Conversation TTS Output node (empty when silent).' },
    { name: 'innerSpeechText', type: 'string', description: 'Speakable inner thought text emitted for Inner Dialogue Buffer passthrough / Thinking Aloud TTS Output (empty when silent).' },
    { name: 'sessionId', type: 'string', description: 'Target robot session ID for TTS delivery.' },
  ],
  properties: {},
  propertySchemas: {},
  async execute(inputs, context) {
    context.abortSignal?.throwIfAborted();
    const prior = isRecord(inputs.loopState) ? inputs.loopState as unknown as EmbodiedToolLoopState : null;
    const origin: EmbodiedTurnOrigin = prior?.origin
      ?? (inputs.origin === 'autonomy' || inputs.origin === 'body_event' ? inputs.origin : 'human');
    const instruction = prior?.instruction
      ?? (typeof inputs.instruction === 'string' ? inputs.instruction : typeof context.userMessage === 'string' ? context.userMessage : '');
    const supportsImages = prior?.supportsImages ?? inputs.supportsImages === true;
    const responseMetadata = prior?.responseMetadata ?? (isRecord(inputs.responseMetadata) ? inputs.responseMetadata : {});
    const userMessageEntry = prior?.userMessageEntry ?? (isRecord(inputs.userMessageEntry) ? inputs.userMessageEntry : undefined);
    const modelRole = prior?.modelRole ?? (typeof inputs.modelRole === 'string' ? inputs.modelRole : undefined);
    const enableThinking = prior?.enableThinking ?? (inputs.enableThinking === true);

    const suppliedObs = isRecord(inputs.observation) ? inputs.observation as unknown as EnvironmentObservation : null;
    const bodyInfo = resolveBodyAvailability(
      prior?.sessionId || (typeof inputs.sessionId === 'string' ? inputs.sessionId : ''),
      suppliedObs,
    );
    const sessionId = bodyInfo.targetSessionId;
    const observation = bodyInfo.observation;
    const capabilities = bodyInfo.capabilities;

    const messages: ProviderMessage[] = prior?.messages
      ? structuredClone(prior.messages)
      : Array.isArray(inputs.initialMessages)
        ? structuredClone(inputs.initialMessages as ProviderMessage[])
        : [];
    const callHistory: Record<string, ToolCallHistoryEntry> = prior?.callHistory
      ? structuredClone(prior.callHistory)
      : {};
    const lastFrameId = prior?.lastFrameId ?? observation?.visual?.id ?? null;
    const stepCount = (prior?.stepCount ?? 0) + 1;
    const timings = isRecord(inputs.timings) ? inputs.timings as ProviderTimings : null;
    const spokenConversationParts = [...(prior?.spokenConversationParts ?? [])];
    const deliveredConversationCount = prior?.deliveredConversationCount ?? 0;

    const baseState: EmbodiedToolLoopState = {
      messages,
      callHistory,
      lastFrameId,
      stepCount,
      sessionId,
      origin,
      instruction,
      supportsImages,
      responseMetadata,
      userMessageEntry,
      modelRole,
      enableThinking,
      spokenConversationParts,
      deliveredConversationCount,
      ...(prior?.lastDeliveredKey ? { lastDeliveredKey: prior.lastDeliveredKey } : {}),
      lastMotionCompletedAt: prior?.lastMotionCompletedAt ?? null,
      observedFramesById: copySafeFrameMap(prior?.observedFramesById),
      pendingVisualReferentFrameId: prior?.pendingVisualReferentFrameId ?? null,
    };

    // ------------------------------------------------------------------
    // 1-Shot Fast Lane (0.8B task-distilled-v35b -> single action or escalate)
    // ------------------------------------------------------------------
    if (!prior && typeof inputs.oneShotResponse === 'string' && inputs.oneShotResponse.trim()) {
      const rawOneShot = inputs.oneShotResponse.trim();
      let parsedOneShot: unknown = null;
      try { parsedOneShot = JSON.parse(rawOneShot); } catch { parsedOneShot = null; }
      if (isPlanningDelegation(parsedOneShot)) {
        const dispatchState: EmbodiedToolDispatchState = {
          ...baseState,
          stepCount: 0,
          pendingItems: [],
          terminal: null,
          escalateToLoop: true,
          oneShotMode: false,
          timings,
        };
        return {
          dispatchState,
          hasSpeech: false,
          hasConversationSpeech: false,
          hasInnerThoughts: false,
          innerEntries: [],
          speechText: '',
          innerSpeechText: '',
          sessionId,
        };
      }

      const hasResponseKey = isRecord(parsedOneShot) && 'response' in parsedOneShot;
      const validation = validateEnvironmentSelectorOutput(rawOneShot, sessionId || undefined, [], hasResponseKey);
      if (!validation.value) {
        // Malformed 1-shot specialist output escalates cleanly into the reasoning loop.
        const dispatchState: EmbodiedToolDispatchState = {
          ...baseState,
          stepCount: 0,
          pendingItems: [],
          terminal: null,
          escalateToLoop: true,
          oneShotMode: false,
          timings,
        };
        return {
          dispatchState,
          hasSpeech: false,
          hasConversationSpeech: false,
          hasInnerThoughts: false,
          innerEntries: [],
          speechText: '',
          innerSpeechText: '',
          sessionId,
        };
      }

      const { program, response, taskDecision } = validation.value;
      const pendingItems: PendingToolDispatchItem[] = [];
      let oneShotActionSummary: Record<string, unknown> | null = null;

      if (program?.steps?.length) {
        const singleStep = program.steps.length === 1 ? program.steps[0] : null;
        const singleAction = singleStep?.kind === 'action' ? singleStep.action : null;
        const isSimpleDirectAction = Boolean(
          singleAction
          && ['requestMotion', 'faceExpression', 'stop', 'captureImage', 'sendText'].includes(singleAction.type!)
          && !singleAction.locomotionGoal,
        );

        if (isSimpleDirectAction && singleAction) {
          const actionId = randomUUID();
          oneShotActionSummary = { ...singleAction, id: actionId };
          const avail = checkPhysicalDispatchAvailability(bodyInfo, Boolean(context.graphExecution), singleAction.type);
          if (avail.ok && context.graphExecution) {
            const actionPayload: Partial<EnvironmentAction> = {
              ...singleAction,
              id: actionId,
              sessionId,
              ...(singleAction.type === 'faceExpression'
                ? {
                    displayToken: createHash('sha256').update(context.graphExecution.occurrenceId).digest('hex').slice(0, 32),
                    displayTimeoutMs: singleAction.displayTimeoutMs ?? 60_000,
                  }
                : {}),
            };
            const prep = safePrepareEnvironmentCommand(actionPayload, {
              allowedActions: [singleAction.type!],
              sessionId,
              username: context.username,
              source: origin === 'human' ? 'user' : 'autonomy',
              correlationId: context.graphExecution.executionId,
              originatingInstruction: instruction,
            });
            if (!prep.ok) {
              pendingItems.push({
                toolCallId: `oneshot:${actionId}`,
                toolName: 'one_shot',
                canonicalKey: 'one_shot:invalid_arguments',
                args: actionPayload as Record<string, unknown>,
                kind: 'immediate',
                immediateResult: {
                  status: 'invalid_arguments',
                  reason: 'invalid_arguments',
                  error: prep.error,
                },
              });
            } else {
              const prepared = prep.prepared;
              const effect = context.graphExecution.dispatch({
                kind: 'coordinator_work',
                actionId: prepared.input.id,
                payload: prepared,
              });
              pendingItems.push({
                toolCallId: `oneshot:${actionId}`,
                toolName: singleAction.type === 'captureImage' ? 'sense_environment' : 'control_posture_or_expression',
                canonicalKey: canonicalToolCallKey('one_shot', actionPayload as Record<string, unknown>),
                args: actionPayload as Record<string, unknown>,
                kind: singleAction.type === 'captureImage' ? 'capture_photo' : 'environment_action',
                actionId: prepared.input.id,
                effectId: effect.effectId,
                sessionId,
                requestedAction: oneShotActionSummary,
                attachImage: false,
              });
            }
          } else {
            pendingItems.push({
              toolCallId: `oneshot:${actionId}`,
              toolName: 'one_shot',
              canonicalKey: `one_shot:${avail.ok ? 'unavailable' : avail.reason}`,
              args: {},
              kind: 'immediate',
              immediateResult: {
                status: 'rejected',
                reason: avail.ok ? 'durable_runtime_required' : avail.reason,
                ...(!avail.ok ? { error: avail.error } : {}),
              },
            });
          }
        } else {
          const requiredStepAction = program.steps
            .map(step => (step.kind === 'action' ? step.action.type : step.kind === 'behavior' ? step.motion?.type : undefined))
            .find((actionType): actionType is EnvironmentAction['type'] => Boolean(
              actionType && capabilities && Array.isArray(capabilities.actions) && !capabilities.actions.includes(actionType),
            ));
          const avail = checkPhysicalDispatchAvailability(bodyInfo, Boolean(context.graphExecution), requiredStepAction);
          if (!avail.ok) {
            pendingItems.push({
              toolCallId: `oneshot:program:${randomUUID().slice(0, 8)}`,
              toolName: 'move_body',
              canonicalKey: canonicalToolCallKey('one_shot_program', { steps: program.steps }),
              args: {},
              kind: 'immediate',
              immediateResult: {
                status: 'rejected',
                reason: avail.reason,
                error: avail.error,
              },
            });
          } else {
            pendingItems.push({
              toolCallId: `oneshot:program:${randomUUID().slice(0, 8)}`,
              toolName: 'move_body',
              canonicalKey: canonicalToolCallKey('one_shot_program', { steps: program.steps }),
              args: {},
              kind: 'active_task',
              activeTaskProgram: program,
              activeTaskDecision: taskDecision ?? {
                outcome: 'act',
                objective: instruction || 'Execute selected robot action',
                completionCriteria: 'Selected action program finishes.',
                reason: '1-shot specialist selection',
                objectiveComplete: false,
                continuationPolicy: 'none',
                requiredCompletionBasis: 'action_result',
              },
              sessionId,
            });
          }
        }
      }

      const immediateOneShotFailure = pendingItems.find(
        item => item.kind === 'immediate'
          && ['rejected', 'failed', 'invalid_arguments', 'cancelled'].includes(String(item.immediateResult?.status ?? '')),
      );
      const oneShotTerminal: EmbodiedTerminalObjective = immediateOneShotFailure
        ? {
            status: immediateOneShotFailure.immediateResult?.status === 'cancelled' ? 'cancelled' : 'failed',
            summary: String(
              immediateOneShotFailure.immediateResult?.error
              || immediateOneShotFailure.immediateResult?.reason
              || `1-shot action ${String(immediateOneShotFailure.immediateResult?.status)}`,
            ),
            ...(response ? { speak_final: response } : {}),
          }
        : {
            status: 'completed',
            summary: taskDecision?.reason || 'Completed 1-shot action.',
            ...(response ? { speak_final: response } : {}),
          };

      const dispatchState: EmbodiedToolDispatchState = {
        ...baseState,
        pendingItems,
        terminal: oneShotTerminal,
        escalateToLoop: false,
        oneShotMode: true,
        oneShotTaskDecision: taskDecision ?? null,
        oneShotActionSummary,
        timings,
      };
      return {
        dispatchState,
        hasSpeech: Boolean(response),
        hasConversationSpeech: Boolean(response),
        hasInnerThoughts: false,
        innerEntries: [],
        speechText: response,
        innerSpeechText: '',
        sessionId,
      };
    }

    // ------------------------------------------------------------------
    // Native Tool-Loop Lane (reasoning-model output)
    // ------------------------------------------------------------------
    const assistantText = typeof inputs.response === 'string' ? inputs.response : '';
    const assistantThinking = typeof inputs.thinking === 'string' ? inputs.thinking : '';
    const toolCalls: ProviderToolCall[] = Array.isArray(inputs.toolCalls)
      ? (inputs.toolCalls as ProviderToolCall[]).filter(tc => Boolean(tc?.function?.name))
      : [];

    // Append assistant turn VERBATIM (preserving reasoning_content + tool_calls for KV cache!)
    const assistantMessage: ProviderMessage = {
      role: 'assistant',
      content: assistantText,
      ...(assistantThinking ? { reasoning_content: assistantThinking } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    messages.push(assistantMessage);

    // Case A: Plain assistant reply with no tool calls -> terminal loop exit!
    if (toolCalls.length === 0) {
      const normalized = normalizeAutonomousSilence(assistantText, origin);
      let emitSpeechText = '';
      if (normalized) {
        const normKey = normalizeSpokenComparison(normalized);
        const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
        const alreadySpoken = Boolean(normKey) && (
          normKey === normJoined
          || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normKey)
        );
        if (!alreadySpoken) {
          spokenConversationParts.push(normalized);
          emitSpeechText = normalized;
        }
      }
      const inner = buildInnerThoughtOutputs(assistantThinking, [], stepCount, origin, Boolean(emitSpeechText));
      const terminal: EmbodiedTerminalObjective = {
        status: 'completed',
        summary: normalized || spokenConversationParts.join(' ').trim() || 'Completed without spoken reply.',
        ...(normalized ? { speak_final: normalized } : {}),
      };
      const dispatchState: EmbodiedToolDispatchState = {
        ...baseState,
        spokenConversationParts: [...spokenConversationParts],
        pendingItems: [],
        terminal,
        escalateToLoop: false,
        oneShotMode: false,
        timings,
        lastToolCalls: [],
        stepSpeechText: emitSpeechText,
      };
      return {
        dispatchState,
        hasSpeech: Boolean(emitSpeechText || inner.innerSpeechText),
        hasConversationSpeech: Boolean(emitSpeechText),
        hasInnerThoughts: inner.hasInnerThoughts,
        innerEntries: inner.innerEntries,
        speechText: emitSpeechText,
        innerSpeechText: inner.innerSpeechText,
        sessionId,
      };
    }

    // Case B: One or more native tool calls
    const pendingItems: PendingToolDispatchItem[] = [];
    const speechParts: string[] = [];
    const innerSpeechParts: string[] = [];
    let terminal: EmbodiedTerminalObjective | null = null;

    for (const tc of toolCalls) {
      const callId = tc.id || `call_${randomUUID().slice(0, 8)}`;
      const toolName = tc.function.name;
      const parsed = parseToolArgs(tc.function.arguments);
      if (parsed.error) {
        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey: canonicalToolCallKey(toolName, { raw: tc.function.arguments }),
          args: {},
          kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', error: parsed.error },
        });
        continue;
      }
      const args = parsed.args;
      const canonicalKey = canonicalToolCallKey(toolName, args);
      const prevEntry = callHistory[canonicalKey];
      const duplicateMeta = prevEntry
        ? {
            duplicate_of_call_id: prevEntry.callId,
            previous_status: prevEntry.status,
            unchanged_since_frame_id: prevEntry.frameId === lastFrameId ? lastFrameId : null,
          }
        : undefined;

      // 1. speak_aloud -> ZERO hidden TTS calls! Emit strictly on speechText / innerSpeechText ports.
      if (toolName === 'speak_aloud') {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        const mode = args.mode === 'inner' ? 'inner' : 'conversation';
        let immediateResult: Record<string, unknown>;
        if (mode === 'inner') {
          if (text) {
            innerSpeechParts.push(text);
            immediateResult = { queued: true, mode: 'inner', text };
          } else {
            immediateResult = { queued: false, mode: 'inner', text: '', reason: 'empty_text' };
          }
        } else if (!text) {
          immediateResult = { queued: false, mode: 'conversation', text: '', reason: 'empty_text' };
        } else {
          const normText = normalizeSpokenComparison(text);
          const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
          const alreadySpoken = Boolean(normText) && (
            normText === normJoined
            || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normText)
          );
          if (alreadySpoken) {
            immediateResult = {
              queued: false,
              deduplicated: true,
              mode: 'conversation',
              text,
              reason: 'already_spoken_in_turn',
            };
          } else {
            speechParts.push(text);
            spokenConversationParts.push(text);
            immediateResult = { queued: true, mode: 'conversation', text };
          }
        }
        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey,
          args,
          duplicateMeta,
          kind: 'speak_aloud',
          immediateResult,
        });
        continue;
      }

      // 2. complete_or_park_objective -> terminal exit + optional speak_final to visible tts-out!
      if (toolName === 'complete_or_park_objective') {
        const rawStatus = typeof args.status === 'string' ? args.status : 'completed';
        const status: EmbodiedTerminalObjective['status'] =
          ['completed', 'parked', 'failed', 'await_user'].includes(rawStatus)
            ? rawStatus as EmbodiedTerminalObjective['status']
            : 'completed';
        const summary = typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim()
          : 'Objective updated.';
        const speakFinal = typeof args.speak_final === 'string'
          ? normalizeAutonomousSilence(args.speak_final, origin)
          : '';
        if (speakFinal) {
          const normFinal = normalizeSpokenComparison(speakFinal);
          const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
          const alreadySpoken = normFinal === normJoined
            || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normFinal);
          if (!alreadySpoken) {
            speechParts.push(speakFinal);
            spokenConversationParts.push(speakFinal);
          }
        }
        terminal = {
          status,
          summary,
          ...(typeof args.evidence_frame_id === 'string' && args.evidence_frame_id.trim()
            ? { evidence_frame_id: args.evidence_frame_id.trim() }
            : {}),
          ...(typeof args.next_hint === 'string' && args.next_hint.trim()
            ? { next_hint: args.next_hint.trim() }
            : {}),
          ...(speakFinal ? { speak_final: speakFinal } : {}),
        };
        const terminalExtraEffects: string[] = [];
        if (
          terminal.evidence_frame_id
          && terminal.evidence_frame_id.startsWith('ainekio-camera-')
          && context.graphExecution
          && bodyInfo.bridgeEnabled
          && sessionId
          && !bodyInfo.bodyOffline
          && !context.graphExecution.frame?.(terminal.evidence_frame_id)
        ) {
          const retainEff = context.graphExecution.dispatch({
            kind: 'coordinator_work',
            payload: {
              type: 'generic',
              handler: 'environment.visual-read',
              resource: `environment-visual-read:${sessionId}`,
              source: 'environment',
              username: context.username,
              maxAttempts: 1,
              input: { sessionId, frameId: terminal.evidence_frame_id },
            },
          });
          terminalExtraEffects.push(retainEff.effectId);
        }
        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey,
          args,
          duplicateMeta,
          kind: 'terminal',
          ...(terminalExtraEffects.length ? { extraEffectIds: terminalExtraEffects } : {}),
          immediateResult: {
            status,
            summary,
            ...(terminal.evidence_frame_id ? { evidence_frame_id: terminal.evidence_frame_id } : {}),
            ...(terminal.next_hint ? { next_hint: terminal.next_hint } : {}),
          },
        });
        continue;
      }

      // 3. sense_environment
      if (toolName === 'sense_environment') {
        const wantsInspectFrame = args.inspect_frame === true;
        const wantsPhoto = args.capture_photo === true;
        if (
          args.points !== undefined
          && (
            !Array.isArray(args.points)
            || args.points.length > 16
            || (args.points.length > 0 && parseImagePointQueries(args.points).length !== args.points.length)
          )
        ) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: {
              ...buildImmediateSenseSnapshot(sessionId, observation),
              status: 'invalid_arguments',
              reason: 'invalid_arguments',
              error: 'sense_environment points must be 1..16 { label, point: [x, y] } entries with coordinates in [0, 1000]',
            },
          });
          continue;
        }
        const pointQueries = parseImagePointQueries(args.points);
        const wantsDepth = args.depth === true || pointQueries.length > 0;
        const markTrackId = typeof args.mark_inspected_track_id === 'string' ? args.mark_inspected_track_id.trim() : '';
        const includeCuriosity = true;

        const currentPerception = sessionId ? getEnvironmentPerception(sessionId) : null;
        const latestSenseObservation = (sessionId ? getLatestEnvironmentObservation(sessionId) : null) ?? observation;
        const markTrackIds = resolveSenseInspectedTrackIds({
          explicitTrackId: markTrackId,
          pointQueries,
          observation: latestSenseObservation,
          perception: currentPerception,
        });
        const perceptionStaleAfterMotion = Boolean(
          prior?.lastMotionCompletedAt
          && (!currentPerception || Date.parse(currentPerception.observedAt) < Date.parse(prior.lastMotionCompletedAt)),
        );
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
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: buildImmediateSenseSnapshot(sessionId, observation, pointQueries),
          });
          continue;
        }

        const senseAvail = checkPhysicalDispatchAvailability(
          bodyInfo,
          Boolean(context.graphExecution),
          wantsPhoto ? 'captureImage' : undefined,
        );
        if (!senseAvail.ok) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: {
              ...buildImmediateSenseSnapshot(sessionId, observation, pointQueries),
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
          });
          continue;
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
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: {
                ...buildImmediateSenseSnapshot(sessionId, observation, pointQueries),
                status: 'invalid_arguments',
                reason: 'invalid_arguments',
                error: prep.error,
              },
            });
            continue;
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
                source: 'environment',
                username: context.username,
                maxAttempts: 1,
                input: { sessionId, vision: { operation: 'depthDemand', consumerId, enabled: true } },
              },
            });
            primaryEffectId ??= eff.effectId;
            if (primaryEffectId !== eff.effectId) extraEffectIds.push(eff.effectId);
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
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: buildImmediateSenseSnapshot(sessionId, observation, pointQueries),
          });
          continue;
        }

        pendingItems.push({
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
        });
        continue;
      }

      // 4. move_body
      if (toolName === 'move_body') {
        const mode = typeof args.mode === 'string' ? args.mode : '';
        const requiredMoveAction: EnvironmentAction['type'] | undefined = mode === 'stop'
          ? 'stop'
          : (mode === 'walk' || mode === 'relative_turn' || mode === 'approach')
            ? 'move'
            : undefined;
        const moveAvail = checkPhysicalDispatchAvailability(bodyInfo, Boolean(context.graphExecution), requiredMoveAction);
        if (!moveAvail.ok) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: {
              status: 'rejected',
              reason: moveAvail.reason,
              error: moveAvail.error,
            },
          });
          continue;
        }

        if (mode === 'stop') {
          const actionId = randomUUID();
          const detach = args.release_servos === true;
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
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
            });
            continue;
          }
          const prepared = prep.prepared;
          const eff = context.graphExecution!.dispatch({
            kind: 'coordinator_work',
            actionId: prepared.input.id,
            payload: prepared,
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'environment_action',
            actionId: prepared.input.id,
            effectId: eff.effectId,
            sessionId,
            requestedAction: { id: prepared.input.id, type: 'stop', detach },
          });
          continue;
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
          args,
          observation,
          sessionId,
          instruction,
          retainedLastFrame,
          fallbackFrameRef,
        );
        if (built.targetNotVisible) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: built.targetNotVisible,
          });
          continue;
        }
        if (built.error || !built.program || !built.decision) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: { status: 'invalid_arguments', error: built.error || 'Could not construct locomotion program' },
          });
          continue;
        }
        if (built.visualFrame?.dataUrl) {
          context.graphExecution.recordFrames?.([built.visualFrame]);
        }
        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey,
          args,
          duplicateMeta,
          kind: 'active_task',
          activeTaskProgram: built.program,
          activeTaskDecision: built.decision,
          sessionId,
          requestedAction: { type: 'move', mode, ...args },
        });
        continue;
      }

      // 5. control_posture_or_expression
      if (toolName === 'control_posture_or_expression') {
        const kind = typeof args.kind === 'string' ? args.kind : '';
        if (kind === 'head_pan_tilt' && (!capabilities || !capabilities.actions.includes('look'))) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: {
              status: 'unsupported_on_body',
              hint: 'This body has no dedicated head pan/tilt servos; use posture or freestyle_gesture instead.',
            },
          });
          continue;
        }

        const requiredPostureAction: EnvironmentAction['type'] | undefined = kind === 'face_expression'
          ? 'faceExpression'
          : (kind === 'posture' || kind === 'freestyle_gesture')
            ? 'requestMotion'
            : kind === 'head_pan_tilt'
              ? 'look'
              : undefined;
        const postureAvail = checkPhysicalDispatchAvailability(bodyInfo, Boolean(context.graphExecution), requiredPostureAction);
        if (!postureAvail.ok) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: {
              status: 'rejected',
              reason: postureAvail.reason,
              error: postureAvail.error,
            },
          });
          continue;
        }

        if (kind === 'face_expression') {
          const expression = typeof args.expression === 'string' ? args.expression.trim() : '';
          if (!expression) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', error: 'face_expression requires expression' },
            });
            continue;
          }
          const allowedExpressions = capabilities?.expressionLibrary?.map(e => e.name) ?? [];
          if (allowedExpressions.length > 0 && !allowedExpressions.includes(expression)) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: {
                status: 'rejected',
                reason: 'expression_unavailable',
                available_expressions: allowedExpressions,
              },
            });
            continue;
          }
          const actionId = randomUUID();
          const token = createHash('sha256')
            .update(`${context.graphExecution!.occurrenceId}:${callId}`)
            .digest('hex')
            .slice(0, 32);
          const prep = safePrepareEnvironmentCommand(
            {
              id: actionId,
              type: 'faceExpression',
              sessionId,
              expression,
              displayToken: token,
              displayTimeoutMs: 60_000,
              displayBackground: false,
            },
            {
              allowedActions: ['faceExpression'],
              sessionId,
              username: context.username,
              source: origin === 'human' ? 'user' : 'autonomy',
              correlationId: context.graphExecution!.executionId,
              originatingInstruction: instruction,
            },
          );
          if (!prep.ok) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
            });
            continue;
          }
          const prepared = prep.prepared;
          const eff = context.graphExecution!.dispatch({
            kind: 'coordinator_work',
            actionId: prepared.input.id,
            payload: prepared,
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'environment_action',
            actionId: prepared.input.id,
            effectId: eff.effectId,
            sessionId,
            requestedAction: { id: prepared.input.id, type: 'faceExpression', expression },
          });
          continue;
        }

        if (kind === 'posture' || kind === 'freestyle_gesture') {
          const description = typeof args.description === 'string' ? args.description.trim() : '';
          if (!description) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', error: `${kind} requires a non-empty description` },
            });
            continue;
          }
          const actionId = randomUUID();
          const prep = safePrepareEnvironmentCommand(
            { id: actionId, type: 'requestMotion', sessionId, description },
            {
              allowedActions: ['requestMotion'],
              sessionId,
              username: context.username,
              source: origin === 'human' ? 'user' : 'autonomy',
              correlationId: context.graphExecution!.executionId,
              originatingInstruction: instruction,
            },
          );
          if (!prep.ok) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
            });
            continue;
          }
          const prepared = prep.prepared;
          const eff = context.graphExecution!.dispatch({
            kind: 'coordinator_work',
            actionId: prepared.input.id,
            payload: prepared,
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'environment_action',
            actionId: prepared.input.id,
            effectId: eff.effectId,
            sessionId,
            requestedAction: { id: prepared.input.id, type: 'requestMotion', description },
          });
          continue;
        }

        if (kind === 'head_pan_tilt') {
          const actionId = randomUUID();
          const prep = safePrepareEnvironmentCommand(
            {
              id: actionId,
              type: 'look',
              sessionId,
              vector: {
                ...(typeof args.pan_deg === 'number' ? { x: args.pan_deg } : {}),
                ...(typeof args.tilt_deg === 'number' ? { y: args.tilt_deg } : {}),
              },
            },
            {
              allowedActions: ['look'],
              sessionId,
              username: context.username,
              source: origin === 'human' ? 'user' : 'autonomy',
              correlationId: context.graphExecution!.executionId,
              originatingInstruction: instruction,
            },
          );
          if (!prep.ok) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
            });
            continue;
          }
          const prepared = prep.prepared;
          const eff = context.graphExecution!.dispatch({
            kind: 'coordinator_work',
            actionId: prepared.input.id,
            payload: prepared,
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'environment_action',
            actionId: prepared.input.id,
            effectId: eff.effectId,
            sessionId,
            requestedAction: { id: prepared.input.id, type: 'look' },
          });
          continue;
        }

        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey,
          args,
          duplicateMeta,
          kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', error: `Unsupported control_posture_or_expression kind: "${kind}"` },
        });
        continue;
      }

      // 6. delegate_operator
      if (toolName === 'delegate_operator') {
        const target = typeof args.target === 'string' ? args.target : '';
        const requestText = typeof args.request === 'string' ? args.request.trim() : '';
        const username = typeof context.username === 'string' ? context.username.trim() : '';
        if (!requestText) {
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'immediate',
            immediateResult: { admitted: false, error: 'delegate_operator requires a non-empty request' },
          });
          continue;
        }

        if (target === 'memory_search') {
          if (!context.graphExecution || !username) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: 'memory_search requires authenticated durable runtime' },
            });
            continue;
          }
          const auth = authorizeDelegation(username, {
            requireOwner: false,
            actionLabel: 'memory_search',
          });
          if (!auth.authorized) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: auth.error },
            });
            continue;
          }
          const eff = context.graphExecution.dispatch({
            kind: 'coordinator_work',
            payload: {
              type: 'semantic_search',
              username,
              source: 'environment',
              maxAttempts: 1,
              input: { query: requestText, limit: 5 },
              metadata: { producer: 'embodied-tool-dispatch' },
            },
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'memory_search',
            effectId: eff.effectId,
          });
          continue;
        }

        if (target === 'big_brother_tool') {
          if (!context.graphExecution || !username) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: 'big_brother_tool requires authenticated durable runtime' },
            });
            continue;
          }
          const auth = authorizeDelegation(username, {
            requireOwner: true,
            actionLabel: 'Big Brother tool execution',
          });
          if (!auth.authorized) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: auth.error },
            });
            continue;
          }
          const delegatedModel = resolveBigBrotherDelegationModel(
            username,
            typeof context.cognitiveMode === 'string' ? context.cognitiveMode : 'environment',
          );
          if (!delegatedModel) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: {
                admitted: false,
                error: 'Big Brother delegation is disabled in the active Local model configuration; complete this turn directly with embodied or conversation tools.',
              },
            });
            continue;
          }
          try {
            const loaded = await loadGraphForMode('big-brother-tool', username);
            const requestedAt = new Date().toISOString();
            const readOnly = args.read_only === true;
            const delegatedCliProvider = (delegatedModel.metadata?.cliProvider === 'claude-code'
              || delegatedModel.metadata?.cliProvider === 'codex'
              || delegatedModel.metadata?.cliProvider === 'gemini')
              ? delegatedModel.metadata.cliProvider
              : undefined;
            const eff = context.graphExecution.dispatch({
              kind: 'coordinator_work',
              payload: {
                type: 'big_brother_escalation',
                handler: 'environment.tools',
                resource: 'big-brother-tools',
                executionScope: 'independent',
                source: 'environment',
                username,
                maxAttempts: 1,
                input: {
                  request: requestText,
                  selectedContext: { currentInstruction: requestText, readOnly },
                  responseContext: { currentInstruction: requestText },
                  requestedAt,
                  options: {
                    ...(readOnly ? { access: 'read-only' } : {}),
                    ...(delegatedCliProvider ? { provider: delegatedCliProvider } : {}),
                    ...(delegatedModel.model ? { model: delegatedModel.model } : {}),
                  },
                  graph: loaded.graph,
                  graphContext: graphContextSnapshot({ ...context, graphExecution: undefined }),
                },
              },
            });
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'big_brother_tool',
              effectId: eff.effectId,
              immediateResult: { admitted: true, work_item_id: eff.effectId },
            });
          } catch (error) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: (error as Error).message },
            });
          }
          continue;
        }

        if (target === 'background_agent') {
          const agentId = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
          if (!context.graphExecution || !username || !agentId) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: 'background_agent requires agent_id and authenticated runtime' },
            });
            continue;
          }
          if (agentId === 'sleep' || agentId === 'workflow.sleep' || agentId === 'sleep-workflow') {
            const sleepAuth = authorizeDelegation(username, {
              requireOwner: true,
              actionLabel: 'Sleep workflow',
            });
            if (!sleepAuth.authorized) {
              pendingItems.push({
                toolCallId: callId,
                toolName,
                canonicalKey,
                args,
                duplicateMeta,
                kind: 'immediate',
                immediateResult: { admitted: false, error: sleepAuth.error },
              });
              continue;
            }
            const catalog = getAgentCatalogSnapshot();
            const sleepAgent = catalog.agents.find(a => a.id === 'sleep-workflow');
            if (!sleepAgent || !sleepAgent.enabled || !sleepAgent.canRun) {
              pendingItems.push({
                toolCallId: callId,
                toolName,
                canonicalKey,
                args,
                duplicateMeta,
                kind: 'immediate',
                immediateResult: { admitted: false, error: 'Sleep workflow is unavailable or disabled' },
              });
              continue;
            }
            const eff = context.graphExecution.dispatch({
              kind: 'coordinator_work',
              payload: {
                type: 'generic',
                handler: 'workflow.sleep',
                executionScope: 'independent',
                source: origin === 'human' ? 'user' : 'autonomy',
                priority: 'low',
                username,
                maxAttempts: 1,
                input: { triggeredBy: 'embodied-tool-dispatch', request: requestText },
              },
            });
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'background_agent',
              immediateResult: { admitted: true, agent_id: 'sleep', work_item_id: eff.effectId },
            });
            continue;
          }
          const catalog = getAgentCatalogSnapshot();
          const agent = catalog.agents.find(a => a.id === agentId);
          const agentAuth = authorizeDelegation(username, {
            requireOwner: isOwnerOnlyBackgroundAgent(agentId, agent?.risk),
            actionLabel: `Background agent "${agentId}"`,
          });
          if (!agentAuth.authorized) {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: agentAuth.error },
            });
            continue;
          }
          if (!agent || !agent.canRun || agent.lifecycle === 'service') {
            pendingItems.push({
              toolCallId: callId,
              toolName,
              canonicalKey,
              args,
              duplicateMeta,
              kind: 'immediate',
              immediateResult: { admitted: false, error: `Background agent "${agentId}" is unavailable or disabled` },
            });
            continue;
          }
          const eff = context.graphExecution.dispatch({
            kind: 'coordinator_work',
            payload: {
              type: agentTaskType(agent.id) as any,
              handler: agent.handler,
              executionScope: 'independent',
              source: origin === 'human' ? 'user' : 'autonomy',
              priority: agent.priority,
              username,
              cognitiveMode: 'environment',
              maxAttempts: 1,
              input: {
                agentId: agent.id,
                args: [],
                triggeredBy: 'embodied-tool-dispatch',
                usesLLM: agent.usesLLM,
                sessionId,
                graphContext: { taskBrief: requestText },
              },
              metadata: { producer: 'embodied-tool-dispatch', selectedAgent: agent.id },
            },
          });
          pendingItems.push({
            toolCallId: callId,
            toolName,
            canonicalKey,
            args,
            duplicateMeta,
            kind: 'background_agent',
            immediateResult: { admitted: true, agent_id: agent.id, work_item_id: eff.effectId },
          });
          continue;
        }

        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey,
          args,
          duplicateMeta,
          kind: 'immediate',
          immediateResult: { admitted: false, error: `Unsupported delegate_operator target: "${target}"` },
        });
        continue;
      }

      pendingItems.push({
        toolCallId: callId,
        toolName,
        canonicalKey,
        args,
        duplicateMeta,
        kind: 'immediate',
        immediateResult: { status: 'unknown_tool', error: `Tool "${toolName}" is not supported` },
      });
    }

    const speechText = speechParts.join(' ').trim();
    const stepDeliveryKey = speechText && context.graphExecution
      ? `${context.graphExecution.executionId}:step:${stepCount}:assistant`
      : undefined;

    if (!terminal && context.graphExecution) {
      if (speechText) {
        context.graphExecution.dispatch({
          kind: 'conversation_feed',
          payload: {
            content: speechText,
            timestamp: Date.now(),
            cognitiveMode: 'environment',
            ...(stepDeliveryKey ? { idempotencyKey: stepDeliveryKey } : {}),
          },
        });
      }
      emitConversationLoopActivity(context.username, {
        executionId: context.graphExecution.executionId,
        ...(typeof context.sessionId === 'string' && context.sessionId ? { chatSessionId: context.sessionId } : {}),
        origin,
        active: true,
        step: stepCount,
        phase: 'dispatch',
        message: describePendingToolActivity(pendingItems, stepCount),
      });
    }

    const dispatchState: EmbodiedToolDispatchState = {
      ...baseState,
      spokenConversationParts: [...spokenConversationParts],
      pendingItems,
      terminal,
      escalateToLoop: false,
      oneShotMode: false,
      timings,
      lastToolCalls: toolCalls,
      stepSpeechText: speechText,
      ...(stepDeliveryKey ? { stepDeliveryKey } : {}),
    };

    const inner = buildInnerThoughtOutputs(assistantThinking, innerSpeechParts, stepCount, origin, Boolean(speechText));
    return {
      dispatchState,
      hasSpeech: Boolean(speechText || inner.innerSpeechText),
      hasConversationSpeech: Boolean(speechText),
      hasInnerThoughts: inner.hasInnerThoughts,
      innerEntries: inner.innerEntries,
      speechText,
      innerSpeechText: inner.innerSpeechText,
      sessionId,
    };
  },
});
