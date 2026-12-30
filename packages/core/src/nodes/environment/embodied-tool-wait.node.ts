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
  evictSupersededStepImages,
  measuredRobotBatteryVoltage,
  perceptionFrameId,
  summarizeEmbodiedTurnAttribution,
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
  resolveInspectedTrackIdsForSense,
  type EnvironmentPerception,
} from '../../environment-interface/perception.js';
import {
  environmentActionHasEnded,
  type EnvironmentFeedback,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import {
  collectSurfacedBodyEventIds,
  extractLiveBodyEvent,
  type LiveBodyEventNotice,
} from '../../environment-interface/body-events.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import {
  computeVisualFrameChange,
  parseImagePointQueries,
  projectPointsFromDepthSpatial,
  projectVlmJpegDataUrl,
  type ImagePointQuery,
} from '../../environment-interface/vlm-image.js';
import { summarizeDepthSpatialClearance, type ActiveTaskState } from '../../environment-interface/active-task.js';
import { getSpeechOutputSettings, robotSpeechDeliveryProgress } from '../../tts/robot-speech.js';
import { loadGraphForMode } from '../../graph-streaming.js';
import { requireGraphNodeOutput } from '../../graph-runtime.js';
import { resolveModel, resolveModelForCognitiveMode, type ModelRole } from '../../model-resolver.js';
import {
  recordShortTermGoalOutcomeInForegroundMind,
  resolveEmbodiedBodyMetadata,
  resolveObservationRobotId,
} from '../../subconscious-governor/foreground-mind.js';
import type { ProviderContentPart, ProviderMessage } from '../../providers/types.js';
import type { ExecutionEvent, ExecutionObjective } from '../../durable-execution/types.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Out-of-context street, vehicle, wildlife, and bathroom-fixture COCO labels
 * from passive RT-DETRv2 that frequently hallucinate on indoor geometry or
 * dark skyboxes. Excluded from passive Environment Mode tool deltas while the
 * full camera JPEG remains attached for the VLM to see real room contents.
 */
export const IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS = new Set<string>([
  'aeroplane',
  'airplane',
  'train',
  'boat',
  'bus',
  'truck',
  'car',
  'motorcycle',
  'motorbike',
  'traffic light',
  'fire hydrant',
  'stop sign',
  'parking meter',
  'surfboard',
  'snowboard',
  'skis',
  'skateboard',
  'baseball bat',
  'baseball glove',
  'tennis racket',
  'frisbee',
  'kite',
  'giraffe',
  'elephant',
  'zebra',
  'bear',
  'cow',
  'horse',
  'sheep',
  'toilet',
]);

const PASSIVE_NON_PERSON_MIN_SCORE = 0.55;
const PASSIVE_NON_PERSON_MIN_BOX_AREA = 0.001;

export function filterPlausiblePassiveDetections<
  T extends { label?: string; score?: number; box?: { width?: number; height?: number } | null },
>(
  objects: readonly T[] | undefined,
): T[] {
  if (!Array.isArray(objects) || objects.length === 0) return [];
  return objects.filter(obj => {
    const label = typeof obj?.label === 'string' ? obj.label.trim().toLowerCase() : '';
    if (!label) return false;
    if (label === 'person') return true;
    if (IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS.has(label)) return false;
    if (typeof obj.score === 'number' && Number.isFinite(obj.score) && obj.score < PASSIVE_NON_PERSON_MIN_SCORE) {
      return false;
    }
    if (
      obj.box
      && typeof obj.box.width === 'number'
      && typeof obj.box.height === 'number'
      && Number.isFinite(obj.box.width)
      && Number.isFinite(obj.box.height)
      && (obj.box.width * obj.box.height) < PASSIVE_NON_PERSON_MIN_BOX_AREA
    ) {
      return false;
    }
    return true;
  });
}

function hasLiveImageInMessages(msgs: readonly ProviderMessage[]): boolean {
  return msgs.some(
    msg => Array.isArray(msg.content) && msg.content.some(part => part.type === 'image_url'),
  );
}

export function isTrackPresentInCurrentView(
  trackId: string,
  perception: EnvironmentPerception | null,
  rawSpatialCuriosity: unknown,
): boolean {
  const trimmed = trackId.trim();
  if (!trimmed) return false;
  if (
    Array.isArray(perception?.objects)
    && filterPlausiblePassiveDetections(perception.objects).some(obj => obj?.trackId?.trim() === trimmed)
  ) {
    return true;
  }
  if (!isRecord(rawSpatialCuriosity)) return false;
  const currentSector = typeof rawSpatialCuriosity.currentSector === 'number' && Number.isInteger(rawSpatialCuriosity.currentSector)
    ? rawSpatialCuriosity.currentSector
    : (typeof rawSpatialCuriosity.sector === 'number' && Number.isInteger(rawSpatialCuriosity.sector)
      ? rawSpatialCuriosity.sector
      : null);
  if (currentSector === null || !Array.isArray(rawSpatialCuriosity.trackedObjects)) return false;
  return rawSpatialCuriosity.trackedObjects.some(item => {
    if (!isRecord(item) || typeof item.trackId !== 'string' || item.trackId.trim() !== trimmed) return false;
    const label = typeof item.label === 'string' ? item.label.trim().toLowerCase() : '';
    if (label && IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS.has(label)) return false;
    return typeof item.sector === 'number' && item.sector === currentSector;
  });
}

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

import {
  applyObstructedSectorsToSpatialCuriosity,
  normalizeSectorList,
  projectSpatialCuriosityWithLoopState,
  resolveStepContinuationEnableThinking,
  sectorFromHeadingDeg,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
export {
  applyObstructedSectorsToSpatialCuriosity,
  projectSpatialCuriosityWithLoopState,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
};

function extractMessageText(content: ProviderMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

function isGoalReplacementUserMessage(msg: ProviderMessage): boolean {
  if (msg.role !== 'user') return false;
  const raw = extractMessageText(msg.content).trim();
  if (!raw || !raw.includes('goal_replacement')) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) && parsed.goal_replacement === true;
  } catch {
    return false;
  }
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Counts trailing consecutive steps invoking `move_body(mode: "relative_turn")`
 * without forward translation (`walk` or `approach`) since the start of the loop
 * or most recent `goal_replacement` user turn. Purely factual telemetry helper.
 */
export function countTrailingInPlaceTurns(
  messages: readonly ProviderMessage[],
  currentPendingItems: readonly PendingToolDispatchItem[] = [],
): number {
  const currentPendingIds = new Set(
    currentPendingItems
      .map(item => item.toolCallId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );

  let count = 0;

  const applyStepCalls = (calls: ReadonlyArray<{ name: string; args: Record<string, unknown> }>): void => {
    let hasTranslation = false;
    let hasRelativeTurn = false;
    for (const call of calls) {
      if (call.name !== 'move_body') continue;
      const mode = typeof call.args.mode === 'string' ? call.args.mode : '';
      if (mode === 'walk' || mode === 'approach') {
        hasTranslation = true;
      } else if (mode === 'relative_turn') {
        hasRelativeTurn = true;
      }
    }
    if (hasTranslation) {
      count = 0;
    } else if (hasRelativeTurn) {
      count += 1;
    }
  };

  for (const msg of messages) {
    if (isGoalReplacementUserMessage(msg)) {
      count = 0;
      continue;
    }
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      continue;
    }
    // Avoid double-counting the current step's assistant turn that embodied-tool-dispatch
    // already appended to `messages` before handing `currentPendingItems` to embodied-tool-wait.
    if (currentPendingIds.size > 0 && msg.tool_calls.some(tc => typeof tc?.id === 'string' && currentPendingIds.has(tc.id))) {
      continue;
    }
    applyStepCalls(
      msg.tool_calls.map(tc => ({
        name: tc?.function?.name ?? '',
        args: parseToolCallArgs(tc?.function?.arguments),
      })),
    );
  }

  if (currentPendingItems.length > 0) {
    applyStepCalls(
      currentPendingItems.map(item => ({
        name: item.toolName,
        args: isRecord(item.args) ? item.args : {},
      })),
    );
  }

  return count;
}

const WALK_ODOMETRY_DROP_ERROR_RE = /Camera tracking lost|Camera observation exceeds configured camera freshness|Position evidence unavailable|No metric camera observation/i;

export function isWalkOdometryDropError(text: unknown): boolean {
  return typeof text === 'string' && WALK_ODOMETRY_DROP_ERROR_RE.test(text);
}

function parseToolMessageJson(content: ProviderMessage['content']): Record<string, unknown> | null {
  const raw = extractMessageText(content).trim();
  if (!raw) return null;
  const firstLine = raw.split('\n')[0]?.trim() ?? '';
  if (!firstLine.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(firstLine) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Derives cumulative consecutive `move_body(mode: "walk")` camera/position
 * odometry-drop failures from loop message history across intervening
 * `sense_environment` steps, resetting only when a `walk` succeeds.
 */
export function countConsecutiveWalkOdometryDrops(
  messages: readonly ProviderMessage[],
): number {
  const walkCallIds = new Set<string>();
  let count = 0;

  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.function?.name !== 'move_body' || typeof tc.id !== 'string' || !tc.id) continue;
        const args = parseToolCallArgs(tc.function.arguments);
        if (args.mode === 'walk') {
          walkCallIds.add(tc.id);
        }
      }
      continue;
    }
    if (msg.role !== 'tool') continue;
    const parsed = parseToolMessageJson(msg.content);
    if (!parsed) continue;
    if (
      typeof parsed.walk_odometry_drop_count === 'number'
      && Number.isFinite(parsed.walk_odometry_drop_count)
      && parsed.walk_odometry_drop_count >= 0
    ) {
      count = Math.floor(parsed.walk_odometry_drop_count);
      continue;
    }
    if (typeof msg.tool_call_id === 'string' && walkCallIds.has(msg.tool_call_id)) {
      const status = typeof parsed.status === 'string' ? parsed.status : '';
      if (status === 'ok' || status === 'completed') {
        count = 0;
      } else {
        const errText = [parsed.error, parsed.message, parsed.reason]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join(' ');
        if (isWalkOdometryDropError(errText)) {
          count += 1;
        }
      }
    }
  }

  return count;
}

const LOCOMOTION_STALL_OR_BLOCK_ERROR_RE = /Locomotion progress stalled|Turn paused:|Forward path blocked|Rear path blocked|Rear sector \d+ is already marked obstructed/i;

export function countConsecutiveLocomotionStalls(
  messages: readonly ProviderMessage[],
): number {
  const moveCallIds = new Set<string>();
  let count = 0;

  for (const msg of messages) {
    if (isGoalReplacementUserMessage(msg)) {
      count = 0;
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.function?.name !== 'move_body' || typeof tc.id !== 'string' || !tc.id) continue;
        const args = parseToolCallArgs(tc.function.arguments);
        if (args.mode !== 'stop') {
          moveCallIds.add(tc.id);
        }
      }
      continue;
    }
    if (msg.role !== 'tool') continue;
    const parsed = parseToolMessageJson(msg.content);
    if (!parsed) continue;
    if (
      typeof parsed.consecutive_locomotion_stalls === 'number'
      && Number.isFinite(parsed.consecutive_locomotion_stalls)
      && parsed.consecutive_locomotion_stalls >= 0
    ) {
      count = Math.floor(parsed.consecutive_locomotion_stalls);
      continue;
    }
    if (typeof msg.tool_call_id === 'string' && moveCallIds.has(msg.tool_call_id)) {
      const status = typeof parsed.status === 'string' ? parsed.status : '';
      if (status === 'ok' || status === 'completed') {
        count = 0;
      } else if (status === 'obstacle_blocked') {
        count += 1;
      } else {
        const errText = [parsed.error, parsed.message, parsed.reason]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join(' ');
        if (LOCOMOTION_STALL_OR_BLOCK_ERROR_RE.test(errText)) {
          count += 1;
        }
      }
    }
  }

  return count;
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
  inspectedTrackIds?: readonly string[],
  obstructedSectors?: readonly number[],
  stalledTurnSign?: 'left' | 'right',
  includeCuriosity = false,
): { delta: Record<string, unknown>; feedback?: EnvironmentFeedback; observation?: EnvironmentObservation; motionCompletedAt: string } {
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

function summarizeSenseDelta(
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
  const filteredPerception = perception
    ? { ...perception, objects: filteredPerceptionObjects }
    : null;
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

  const detections = filteredPerceptionObjects.slice(0, 12).map(compactPerceptionObject);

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
    : (failed && feedback
      ? feedback.type
      : (frameStale ? 'stale_frame' : 'ok'));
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
    ...(options?.missingCapturedFrame
      ? { error: 'Correlated camera observation arrived without a valid JPEG frame.' }
      : (failed && feedback?.message
        ? { error: feedback.message }
        : (frameStale && invalidPerceptionError ? { error: invalidPerceptionError } : {}))),
  };
  return { delta, allInspectedTrackIds, unforwardedTrackIds };
}

function stateMeasurementOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

const FRESH_INSPECT_VISUAL_MAX_AGE_MS = 2_500;

function isFreshObservationVisualFrame(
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
  if (!Number.isFinite(tsMs)) {
    return false;
  }
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? FRESH_INSPECT_VISUAL_MAX_AGE_MS;
  const ageMs = nowMs - tsMs;
  if (ageMs < -50 || ageMs > maxAgeMs) {
    return false;
  }
  if (options?.lastMotionCompletedAt) {
    const motionMs = Date.parse(options.lastMotionCompletedAt);
    if (Number.isFinite(motionMs) && tsMs < motionMs - 50) {
      return false;
    }
  }
  return true;
}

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
    { name: 'reasoningEffort', type: 'string', optional: true, description: 'Carried provider reasoning effort tier for loop iterations 2..N.' },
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
    const state = structuredClone(inputs.dispatchState) as EmbodiedDispatchStateWithObstructions;
    const execution = context.graphExecution;
    let messages: ProviderMessage[] = Array.isArray(state.messages) ? state.messages : [];
    const callHistory = state.callHistory ?? {};
    const priorStepFrameId = state.lastFrameId ?? null;
    let lastFrameId = priorStepFrameId;
    const fallbackObservation = (isRecord(inputs.observation)
      ? inputs.observation
      : (isRecord((context as Record<string, unknown>).environmentObservation)
        ? (context as Record<string, unknown>).environmentObservation
        : null)) as EnvironmentObservation | null;
    let latestObservation: EnvironmentObservation | null = (state.sessionId
      ? getLatestEnvironmentObservation(state.sessionId) ?? null
      : null) ?? fallbackObservation;
    let latestFeedback: EnvironmentFeedback | null = null;
    let latestBridgeRecord: Record<string, unknown> | null = null;
    let terminal: EmbodiedTerminalObjective | null = state.terminal;

    // 1. Collect results for all pending tool items
    const resumedObjective = extractResumedObjective(context as Record<string, unknown>);
    const alreadySurfacedSubconsciousIds = collectSurfacedSubconsciousEventIds(messages);
    const seenSubconsciousEventIds = new Set<string>(alreadySurfacedSubconsciousIds);
    const alreadySurfacedBodyEventIds = collectSurfacedBodyEventIds(messages);
    const seenBodyEventIds = new Set<string>(alreadySurfacedBodyEventIds);
    const steeringNotices: SteeringNotice[] = [];
    const subconsciousSteerNotices: SubconsciousSteerNotice[] = [];
    const liveBodyEventNotices: LiveBodyEventNotice[] = [];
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
    const workReceiptAtByEffectId = new Map<string, number>();

    const delivery = isRecord(inputs.ttsDelivery) ? inputs.ttsDelivery : null;
    const ttsRoute = typeof delivery?.route === 'string' ? delivery.route : 'local';
    const ttsAccepted = typeof delivery?.accepted === 'boolean'
      ? delivery.accepted
      : (typeof inputs.ttsQueued === 'boolean' ? inputs.ttsQueued : true);
    const ttsDeliveryId = (typeof inputs.ttsItemId === 'string' && inputs.ttsItemId)
      || (typeof delivery?.deliveryId === 'string' ? delivery.deliveryId : '');
    const ttsReason = typeof delivery?.reason === 'string' && delivery.reason ? delivery.reason : undefined;
    const beatDeliveriesByUtteranceId = new Map<string, { deliveryId: string; accepted: boolean; reason?: string }>();
    for (const bd of Array.isArray(delivery?.beatDeliveries) ? delivery.beatDeliveries : []) {
      if (isRecord(bd) && typeof bd.utteranceId === 'string' && bd.utteranceId) {
        beatDeliveriesByUtteranceId.set(bd.utteranceId, {
          deliveryId: typeof bd.deliveryId === 'string' ? bd.deliveryId : '', accepted: bd.accepted === true,
          ...(typeof bd.reason === 'string' && bd.reason ? { reason: bd.reason } : {}),
        });
      }
    }

    for (const item of state.pendingItems) {
      if (item.kind === 'environment_action' && item.actionId && !item.nonBlocking) {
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
      if (event.kind === 'body_event') {
        if (!seenBodyEventIds.has(event.eventId)) {
          seenBodyEventIds.add(event.eventId);
          const notice = extractLiveBodyEvent(event);
          if (notice) liveBodyEventNotices.push(notice);
        }
        return;
      }
      if (event.kind === 'work_result' && typeof payload.effectId === 'string') {
        const effId = payload.effectId;
        if (pendingEffectIds.has(effId)) {
          pendingEffectIds.delete(effId);
          const workRes = isRecord(payload.result) ? payload.result : { state: 'completed' };
          workResultByEffectId.set(effId, workRes);
          workReceiptAtByEffectId.set(effId, typeof event.createdAt === 'number' && Number.isFinite(event.createdAt) && event.createdAt > 0 ? event.createdAt : Date.now());
          if (
            workRes.state === 'completed'
            && isRecord(workRes.result)
            && isRecord(workRes.result.visual)
            && !(isRecord(workRes.result.vision) && workRes.result.vision.operation === 'freshPerception')
          ) {
            const vis = workRes.result.visual as unknown as EnvironmentVisualFrame;
            if (typeof vis.id === 'string' && validEnvironmentJpegDataUrl(vis.dataUrl)) {
              execution?.recordFrames?.([vis]);
              lastFrameId = vis.id;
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
          }
        }
      }
    };

    const isSoloConversationSpeechStep = !terminal && state.pendingItems.length > 0
      && state.pendingItems.every(it => it.kind === 'speak_aloud' && it.args.mode !== 'inner' && it.immediateResult?.queued === true);
    const soloRobotSpeechDeliveryIds: string[] = isSoloConversationSpeechStep && ttsRoute === 'robot' && ttsAccepted
      ? (beatDeliveriesByUtteranceId.size > 0
          ? [...beatDeliveriesByUtteranceId.values()].filter(bd => bd.accepted && Boolean(bd.deliveryId)).map(bd => bd.deliveryId)
          : (ttsDeliveryId ? [ttsDeliveryId] : []))
      : [];
    const TERMINAL_SPEECH_STATUSES = new Set(['completed', 'failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown', 'submitted_to_local_playback']);
    const isRobotSpeechCurrentlyDisabled = (): boolean => {
      if ((context as Record<string, unknown>).ttsMuted === true) return true;
      const uname = typeof context.username === 'string' ? context.username.trim() : '';
      if (!uname || uname === 'anonymous' || uname === 'guest') return false;
      try { return getSpeechOutputSettings(uname).speechDisabled === true; } catch { return false; }
    };
    const hasPendingSoloRobotSpeech = (): boolean => {
      if (!execution || soloRobotSpeechDeliveryIds.length === 0 || isRobotSpeechCurrentlyDisabled() || steeringNotices.some(s => s.replaceGoal)) return false;
      const recordedEvents: ExecutionEvent[] = execution.events();
      return soloRobotSpeechDeliveryIds.some(did => {
        const workReceipt = recordedEvents.find((ev: ExecutionEvent) => ev.kind === 'work_result' && (ev.payload as Record<string, any> | undefined)?.effectId === did)?.payload as Record<string, any> | undefined;
        if (workReceipt?.result?.state === 'completed' && (!Array.isArray(workReceipt.result.result?.actionIds) || workReceipt.result.result.actionIds.length === 0)) return false;
        return !TERMINAL_SPEECH_STATUSES.has(robotSpeechDeliveryProgress({ deliveryId: did, route: 'robot' }, recordedEvents).status);
      });
    };

    // First check any already-recorded events (for replay safety!)
    if (execution && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0 || hasPendingSoloRobotSpeech())) {
      for (const existing of execution.events()) {
        consumeEvent(existing);
      }
      while (!cancelledByUser && !parkedBySubconscious && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0 || hasPendingSoloRobotSpeech())) {
        const event = execution.waitForEvent('embodied_tool_result');
        consumeEvent(event);
      }
    }

    let lastMotionCompletedAt: string | null = state.lastMotionCompletedAt ?? null;
    let observedFramesById: Record<string, RetainedObservationEvidence> = copySafeFrameMap(state.observedFramesById);
    let priorReferentFrameId: string | null = state.pendingVisualReferentFrameId ?? null;
    let stepProducedReferentFrameId: string | null = null;
    const loopInspectedTrackIds = new Set<string>(
      (state.inspectedTrackIds ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
    );
    const loopObstructedSectors = new Set<number>(normalizeSectorList(state.obstructedSectors));
    let walkOdometryDropCount = typeof state.walkOdometryDropCount === 'number'
      && Number.isFinite(state.walkOdometryDropCount)
      && state.walkOdometryDropCount >= 0
      ? Math.floor(state.walkOdometryDropCount)
      : countConsecutiveWalkOdometryDrops(messages);
    let consecutiveLocomotionStalls = typeof state.consecutiveLocomotionStalls === 'number'
      && Number.isFinite(state.consecutiveLocomotionStalls)
      && state.consecutiveLocomotionStalls >= 0
      ? Math.floor(state.consecutiveLocomotionStalls)
      : countConsecutiveLocomotionStalls(messages);
    const includeTurnCuriosity = state.origin === 'autonomy';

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
                  rawCuriosityForStall,
                  [...loopInspectedTrackIds],
                  [...loopObstructedSectors],
                  stalledTurnDirection,
                )
              : (isRecord(summary.delta.curiosity)
                ? applyObstructedSectorsToSpatialCuriosity(
                    summary.delta.curiosity,
                    [...loopObstructedSectors],
                    stalledTurnDirection,
                  ) as Record<string, unknown>
                : undefined);
            if (updatedCuriosity) {
              summary.delta.curiosity = updatedCuriosity;
            }
          }
        } else if (currentSector !== null) {
          if (motionMode === 'walk') {
            const dir = typeof item.args?.direction === 'string' ? item.args.direction : 'forward';
            if (dir === 'back' || dir === 'backward') {
              snaggedSector = (currentSector + 4) % 8;
            } else if (dir === 'left') {
              snaggedSector = (currentSector + 2) % 8;
            } else if (dir === 'right') {
              snaggedSector = (currentSector + 6) % 8;
            } else {
              snaggedSector = currentSector;
            }
          } else if (motionMode === 'approach') {
            snaggedSector = currentSector;
          }
        }
        if (snaggedSector !== null) {
          loopObstructedSectors.add(snaggedSector);
          const targetMoveSessionId = item.sessionId || state.sessionId;
          if (execution && typeof execution.dispatch === 'function' && targetMoveSessionId) {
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
                  vision: {
                    operation: 'markObstructed',
                    sector: snaggedSector,
                    headingDeg: snaggedSector * 45,
                  },
                },
              },
            });
          }
          if (includeTurnCuriosity) {
            const updatedCuriosity = rawCuriosityForStall
              ? projectSpatialCuriosityWithLoopState(
                  rawCuriosityForStall,
                  [...loopInspectedTrackIds],
                  [...loopObstructedSectors],
                  stalledTurnDirection,
                )
              : (isRecord(summary.delta.curiosity)
                ? applyObstructedSectorsToSpatialCuriosity(
                    summary.delta.curiosity,
                    [...loopObstructedSectors],
                    stalledTurnDirection,
                  ) as Record<string, unknown>
                : undefined);
            if (updatedCuriosity) {
              summary.delta.curiosity = updatedCuriosity;
            }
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
      if (summary.observation) latestObservation = summary.observation;
      if (summary.feedback) latestFeedback = summary.feedback;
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
      // Also capture subconscious_steer / subconscious_park / body_event events consumed during child robot-active-task waits
      for (const existing of execution.events()) {
        if (
          existing.kind === 'subconscious_steer'
          || existing.kind === 'subconscious_park'
          || existing.kind === 'body_event'
        ) {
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
        const matchedBeat = item.utteranceId ? beatDeliveriesByUtteranceId.get(item.utteranceId) : undefined;
        const itemAccepted = matchedBeat ? matchedBeat.accepted : ttsAccepted;
        const itemDeliveryId = matchedBeat ? matchedBeat.deliveryId : ttsDeliveryId;
        const itemReason = matchedBeat?.reason ?? ttsReason;
        if (ttsRoute === 'robot') {
          if (!itemAccepted) {
            const delta: Record<string, unknown> = {
              queued: false,
              route: 'robot',
              delivery_id: itemDeliveryId,
              status: 'rejected',
              ...(itemReason ? { reason: itemReason } : {}),
            };
            resultsByCallId.set(item.toolCallId, { delta, status: 'rejected' });
            continue;
          }
          const speechProg = execution && itemDeliveryId
            ? robotSpeechDeliveryProgress({ deliveryId: itemDeliveryId, route: 'robot' }, execution.events())
            : null;
          if (speechProg && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(speechProg.status)) {
            const delta: Record<string, unknown> = {
              queued: true, route: 'robot', delivery_id: itemDeliveryId, status: speechProg.status,
              ...(speechProg.error ? { reason: String(speechProg.error) } : {}),
            };
            resultsByCallId.set(item.toolCallId, { delta, status: speechProg.status });
            continue;
          }
          const resolvedSpeechStatus = speechProg?.status === 'completed' ? 'completed' : 'admitted_to_robot_speaker';
          const delta: Record<string, unknown> = {
            queued: true, route: 'robot', delivery_id: itemDeliveryId, status: resolvedSpeechStatus,
            ...(item.args.mode !== 'inner' ? { already_delivered_to_user: true } : {}),
          };
          resultsByCallId.set(item.toolCallId, { delta, status: resolvedSpeechStatus });
          continue;
        }
        const delta: Record<string, unknown> = {
          queued: itemAccepted,
          route: 'local',
          delivery_id: itemDeliveryId,
          status: itemAccepted ? 'submitted_to_local_playback' : 'rejected',
          ...(itemAccepted && item.args.mode !== 'inner' ? { already_delivered_to_user: true } : {}),
          ...(itemReason ? { reason: itemReason } : {}),
        };
        resultsByCallId.set(item.toolCallId, { delta, status: String(delta.status) });
        continue;
      }

      if (item.kind === 'immediate' || item.kind === 'terminal' || item.kind === 'background_agent' || item.kind === 'big_brother_tool') {
        const delta = { ...(item.immediateResult ?? { status: 'ok' }) };
        if (item.toolName === 'move_body' && delta.status === 'obstacle_blocked') {
          consecutiveLocomotionStalls += 1;
          delta.consecutive_locomotion_stalls = consecutiveLocomotionStalls;
        }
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
        let rejectedStaleVisual: { id?: string; observedAt: string; ageMs: number } | null = null;
        const wallNowMs = Date.now();
        const motionMs = lastMotionCompletedAt ? Date.parse(lastMotionCompletedAt) : NaN;
        for (const eid of [item.effectId, ...(item.extraEffectIds ?? [])]) {
          if (!eid) continue;
          const rec = workResultByEffectId.get(eid);
          if (rec?.state === 'completed' && isRecord(rec.result)) {
            extraResults.push(rec.result);
            if (!workVisualFrame && isRecord(rec.result.visual)) {
              const vis = rec.result.visual as unknown as EnvironmentVisualFrame;
              const visTsMs = typeof vis.timestamp === 'string' ? Date.parse(vis.timestamp) : NaN;
              const receiptNowMs = workReceiptAtByEffectId.get(eid) ?? wallNowMs;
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
        const fb = item.actionId ? feedbackByActionId.get(item.actionId) : undefined;
        let frame = (item.actionId ? capturedFramesByActionId.get(item.actionId) : undefined)
          ?? workVisualFrame
          ?? item.immediateFrame
          ?? null;
        if (!frame && item.kind === 'visual_read' && item.args.inspect_frame === true) {
          const freshObsFrame = [latestObservation?.visual, ...(latestObservation?.visuals ?? [])].find(
            candidate => isFreshObservationVisualFrame(candidate, { lastMotionCompletedAt }),
          );
          if (freshObsFrame) {
            frame = freshObsFrame;
          }
        }
        if (frame?.id) {
          lastFrameId = frame.id;
          if (typeof frame.dataUrl === 'string' && frame.dataUrl.length > 0) {
            execution?.recordFrames?.([frame]);
          }
        }
        const requestedPoints = parseImagePointQueries(item.args.points);
        const explicitTrackId = typeof item.args.mark_inspected_track_id === 'string'
          ? item.args.mark_inspected_track_id.trim()
          : '';
        const missingCapturedFrame = Boolean(
          item.kind === 'capture_photo' && item.actionId && missingCaptureFrameActionIds.has(item.actionId) && !frame,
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
        for (const tid of senseSummary.allInspectedTrackIds) {
          loopInspectedTrackIds.add(tid);
        }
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
        if (!missingCapturedFrame && !frame && senseFrameId) {
          const matchedObsFrame = [latestObservation?.visual, ...(latestObservation?.visuals ?? [])].find(
            f => f && f.id === senseFrameId && typeof f.dataUrl === 'string' && f.dataUrl.length > 0 && validEnvironmentJpegDataUrl(f.dataUrl),
          );
          if (matchedObsFrame) {
            lastFrameId = matchedObsFrame.id;
            execution?.recordFrames?.([matchedObsFrame]);
          }
        }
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
        const status = fb?.type ?? (item.nonBlocking ? 'admitted' : 'completed');
        if (!item.nonBlocking && item.requestedAction && ['requestMotion', 'look', 'move'].includes(String(item.requestedAction.type))) {
          lastMotionCompletedAt = fb?.timestamp ?? new Date().toISOString();
        }
        const fbData = isRecord(fb?.data) ? fb.data : {};
        const delta: Record<string, unknown> = {
          status,
          action_id: item.actionId ?? '',
          applied: status === 'completed',
          ...(item.nonBlocking && !fb ? { concurrent_with_speech: true } : {}),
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
    if (state.pendingItems.length > 0) {
      const consecutiveInPlaceTurns = countTrailingInPlaceTurns(messages, state.pendingItems);
      const lastToolIdx = state.pendingItems.length - 1;
      for (let i = 0; i < state.pendingItems.length; i += 1) {
        const item = state.pendingItems[i]!;
        const resolved = resultsByCallId.get(item.toolCallId) ?? { delta: { status: 'ok' }, status: 'ok' };
        const isMoveOrSense = item.toolName === 'move_body' || item.toolName === 'sense_environment';
        const prevCallEntry = callHistory[item.canonicalKey];
        const currentFrameId = typeof resolved.delta.frame_id === 'string' && resolved.delta.frame_id
          ? resolved.delta.frame_id
          : lastFrameId;
        const currentYawDeg = typeof resolved.delta.yaw_deg === 'number' && Number.isFinite(resolved.delta.yaw_deg)
          ? resolved.delta.yaw_deg
          : null;
        const stepExecutedBodyMotion = state.pendingItems.some(
          p => p.kind === 'active_task'
            || (p.kind === 'environment_action'
              && p.requestedAction
              && ['requestMotion', 'look', 'move'].includes(String(p.requestedAction.type))),
        );
        const movedSincePrevCall = Boolean(
          (prevCallEntry && (lastMotionCompletedAt ?? null) !== (prevCallEntry.lastMotionCompletedAt ?? null))
          || (!prevCallEntry && stepExecutedBodyMotion && Boolean(lastMotionCompletedAt))
          || (
            prevCallEntry
            && currentYawDeg !== null
            && typeof prevCallEntry.yawDeg === 'number'
            && Number.isFinite(prevCallEntry.yawDeg)
            && Math.abs(wrapSignedYawDeg(currentYawDeg - prevCallEntry.yawDeg)) >= 3
          )
          || (
            typeof resolved.delta.displacement_m === 'number'
            && Number.isFinite(resolved.delta.displacement_m)
            && Math.abs(resolved.delta.displacement_m) >= 0.03
          ),
        );
        const effectiveDuplicateMeta = item.duplicateMeta
          ? {
              ...item.duplicateMeta,
              unchanged_since_frame_id:
                !movedSincePrevCall
                && prevCallEntry?.frameId
                && currentFrameId
                && prevCallEntry.frameId === currentFrameId
                  ? currentFrameId
                  : null,
            }
          : undefined;
        const enrichedDelta: Record<string, unknown> = {
          ...resolved.delta,
          // Factual duplicate-call annotation ONLY (no Gate-3 3-strike breaker!)
          ...(effectiveDuplicateMeta ? effectiveDuplicateMeta : {}),
          // Factual consecutive in-place turn telemetry ONLY (no Gate-3 maxSteps breaker!)
          ...(isMoveOrSense && consecutiveInPlaceTurns >= 2
            ? { consecutive_turns_in_place: consecutiveInPlaceTurns }
            : {}),
          ...(isMoveOrSense && consecutiveInPlaceTurns >= 3
            ? { in_place_turn_stagnation: true }
            : {}),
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
          // Attach non-cancelling physical body events (e.g. rapid_movement) collected during this step
          ...(i === lastToolIdx && liveBodyEventNotices.length > 0
            ? {
                live_body_events: liveBodyEventNotices,
              }
            : {}),
        };

        // Update factual duplicate history
        callHistory[item.canonicalKey] = {
          callId: item.toolCallId,
          status: resolved.status,
          frameId: currentFrameId,
          lastMotionCompletedAt,
          yawDeg: currentYawDeg,
        };

        const frame = resolved.imageFrame;
        let canAttachJpeg = Boolean(
          state.supportsImages && frame?.dataUrl && validEnvironmentJpegDataUrl(frame.dataUrl),
        );
        const stationaryDuplicate = Boolean(
          effectiveDuplicateMeta
          && !movedSincePrevCall
          && (
            effectiveDuplicateMeta.unchanged_since_frame_id
            || (
              typeof enrichedDelta.visual_change_ncc === 'number'
              && enrichedDelta.visual_change_ncc >= 0.94
              && (typeof enrichedDelta.visual_change_mad !== 'number' || enrichedDelta.visual_change_mad <= 2.0)
            )
          ),
        );
        if (canAttachJpeg && stationaryDuplicate && hasLiveImageInMessages(messages)) {
          enrichedDelta.image_already_in_context = true;
          canAttachJpeg = false;
        }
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
      if (attachedNewImage) {
        messages = evictSupersededStepImages(messages);
      }
    }

    // Handle goal-replacing interruption: evict old raw base64 images & append new role:"user" turn!
    let nextMessages = messages;
    let nextInstruction = state.instruction;
    if (goalReplacingSteering.length > 0 && !cancelledByUser) {
      nextMessages = evictCompletedGoalImages(messages);
      observedFramesById = Object.create(null);
      priorReferentFrameId = null;
      stepProducedReferentFrameId = null;
      const combined = goalReplacingSteering.map(s => s.text).join('\n');
      nextInstruction = combined;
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
    const isInnerCompose = context.composeTarget === 'inner';
    const inProgressPrev = typeof execution?.task === 'function' ? execution.task() : null;
    const hasActiveMultiStepObjective = Boolean(
      resumedObjective
      || (inProgressPrev && !inProgressPrev.decision?.objectiveComplete),
    );
    const nextEnableThinking = resolveStepContinuationEnableThinking({
      origin: state.origin,
      pendingItems: state.pendingItems,
      lastToolCalls: state.lastToolCalls,
      liveBodyEventNotices,
      subconsciousSteerCount: subconsciousSteerNotices.length,
      hasActiveMultiStepObjective,
      goalReplacedByHuman: goalReplacingSteering.length > 0 && !cancelledByUser,
    });
    const resolvedEffort = typeof state.reasoningEffort === 'string' && state.reasoningEffort.trim()
      ? state.reasoningEffort.trim()
      : 'low';
    const nextReasoningEffort = nextEnableThinking ? resolvedEffort : undefined;
    const portReasoningEffort = nextEnableThinking ? resolvedEffort : '';
    const inReplyTo = state.userMessageEntry?.role === 'user' && isRecord(state.userMessageEntry.meta)
      ? state.userMessageEntry.meta.idempotencyKey
      : undefined;
    const isTerminal = Boolean(terminal);
    if (!isTerminal) {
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
      const stepSpeechText = isInnerCompose ? '' : (state.stepSpeechText ?? '').trim();
      const stepDeliveryKey = state.stepDeliveryKey
        || (stepSpeechText && execution ? `${execution.executionId}:step:${state.stepCount}:assistant` : undefined);
      const hasMidLoopReply = stepSpeechText.length > 0;
      const midLoopBodyMeta = resolveEmbodiedBodyMetadata(latestObservation, state.sessionId || null);
      const midLoopDeliveryContext = hasMidLoopReply
        ? {
            environmentConversationResponse: stepSpeechText,
            environmentConversationMetadata: {
              ...state.responseMetadata,
              ...(inReplyTo ? { inReplyTo } : {}),
              ...(stepDeliveryKey ? { idempotencyKey: stepDeliveryKey } : {}),
              ...(midLoopBodyMeta ? { body: midLoopBodyMeta } : {}),
              origin: state.origin,
              loopStep: state.stepCount,
              progressUpdate: true,
              embodiedTurn: summarizeEmbodiedTurnAttribution({
                messages: nextMessages,
                origin: state.origin,
                objectiveStatus: 'in_progress',
                stepCount: state.stepCount,
                observedFramesById,
              }),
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
      const soloConversationSpeechStep = state.pendingItems.length > 0
        && state.pendingItems.every(
          it => it.kind === 'speak_aloud' && it.args.mode !== 'inner' && it.immediateResult?.queued === true,
        )
        && steeringNotices.length === 0
        && subconsciousSteerNotices.length === 0
        && liveBodyEventNotices.length === 0
        && !parkedBySubconscious;
      const nextLoopState: EmbodiedLoopStateWithObstructions = {
        messages: nextMessages,
        callHistory,
        lastFrameId,
        stepCount: state.stepCount,
        sessionId: state.sessionId,
        origin: state.origin,
        instruction: nextInstruction,
        supportsImages: state.supportsImages,
        responseMetadata: state.responseMetadata,
        userMessageEntry: state.userMessageEntry,
        modelRole: state.modelRole,
        enableThinking: nextEnableThinking,
        ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
        spokenConversationParts: state.spokenConversationParts ?? [],
        deliveredConversationCount: nextDeliveredCount,
        ...(nextLastDeliveredKey ? { lastDeliveredKey: nextLastDeliveredKey } : {}),
        lastMotionCompletedAt,
        observedFramesById,
        pendingVisualReferentFrameId: nextPendingReferent,
        inspectedTrackIds: [...loopInspectedTrackIds],
        obstructedSectors: [...loopObstructedSectors].sort((a, b) => a - b),
        walkOdometryDropCount,
        consecutiveLocomotionStalls,
        priorStepWasSoloConversationSpeech: soloConversationSpeechStep,
        ...(state.lastConversationUtteranceId ? { lastConversationUtteranceId: state.lastConversationUtteranceId } : {}),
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
        reasoningEffort: portReasoningEffort,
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
    if (terminal?.status === 'completed') {
      const failedFeedback = latestFeedback
        && ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(latestFeedback.type)
        ? latestFeedback
        : null;
      const failedResultEntry = [...resultsByCallId.values()].find(entry =>
        ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown', 'invalid_arguments', 'incomplete', 'missing_frame'].includes(entry.status),
      );
      if (failedFeedback) {
        terminal = {
          ...terminal,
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
          ...terminal,
          status: failedResultEntry.status === 'cancelled' ? 'cancelled' : 'failed',
          summary: failedSummary,
        };
      }
    }
    const effectiveTerminal: EmbodiedTerminalObjective = terminal ?? {
      status: 'completed',
      summary: 'Completed.',
    };
    const explicitFinal = isInnerCompose ? '' : (effectiveTerminal.speak_final ?? '').trim();
    const allSpokenParts = isInnerCompose ? [] : (state.spokenConversationParts ?? []);
    const accumulatedSpoken = allSpokenParts.join(' ').trim();
    const finalReply = accumulatedSpoken || explicitFinal;
    const alreadyDelivered = state.deliveredConversationCount ?? 0;
    const undeliveredParts = allSpokenParts.slice(alreadyDelivered);
    const undeliveredReply = undeliveredParts.join(' ').trim()
      || (alreadyDelivered === 0 ? explicitFinal : '');
    const hasFinalReply = !isInnerCompose && undeliveredReply.length > 0;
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
      objective: resumedObjective?.objective || state.instruction || effectiveTerminal.summary,
      completionCriteria: resumedObjective?.completionCriteria || effectiveTerminal.summary,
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

    const terminalBodyMeta = resolveEmbodiedBodyMetadata(latestObservation, state.sessionId || null);
    const embodiedTurn = summarizeEmbodiedTurnAttribution({
      messages: nextMessages,
      origin: state.origin,
      objectiveStatus: effectiveTerminal.status,
      stepCount: state.stepCount,
      observedFramesById,
    });
    const deliveryMetadata = {
      ...state.responseMetadata,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(terminalDeliveryKey ? { idempotencyKey: terminalDeliveryKey } : {}),
      ...(terminalBodyMeta ? { body: terminalBodyMeta } : {}),
      origin: state.origin,
      objectiveStatus: effectiveTerminal.status,
      terminalReply: true,
      embodiedTurn,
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
      reasoningEffort: portReasoningEffort,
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
