import type { EnvironmentPerception } from '../../environment-interface/perception.js';
import type { PendingToolDispatchItem } from '../../environment-interface/tool-loop.js';
import type { EnvironmentVisualFrame } from '../../environment-interface/types.js';
import { resolveModel, resolveModelForCognitiveMode, type ModelRole } from '../../models/model-resolver.js';
import type { ProviderMessage, ProviderTimings } from '../../providers/types.js';
import {
  IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS,
  isImplausibleCompanionAffordanceLabel,
} from '../../types/environment.js';

export { IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS, isImplausibleCompanionAffordanceLabel };

export interface ResolvedPendingCallResult {
  delta: Record<string, unknown>;
  imageFrame?: EnvironmentVisualFrame | null;
  status: string;
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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
    if (isImplausibleCompanionAffordanceLabel(label)) return false;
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

export function hasLiveImageInMessages(msgs: readonly ProviderMessage[]): boolean {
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

export function isSafeObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

export function copySafeFrameMap<T>(source: Record<string, T> | undefined): Record<string, T> {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function extractMessageText(content: ProviderMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

export function isGoalReplacementUserMessage(msg: ProviderMessage): boolean {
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

export const LOCOMOTION_STALL_OR_BLOCK_ERROR_RE = /Locomotion progress stalled|Turn paused:|Forward path blocked|Rear path blocked|Rear sector \d+ is already marked obstructed/i;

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

export function resolveServingContextWindow(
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

export function buildEmbodiedStepTelemetry(params: {
  stepCount: number;
  timings: ProviderTimings | null | undefined;
  modelRole: string | undefined;
  cognitiveMode: string | undefined;
  username: string | undefined;
}) {
  const { stepCount, timings, modelRole, cognitiveMode, username } = params;
  const promptTokens = timings ? (timings.cacheN ?? 0) + (timings.promptN ?? 0) : null;
  const nCtx = timings ? resolveServingContextWindow(modelRole, cognitiveMode, username) : null;
  return {
    stepCount,
    promptTokens,
    nCtx,
    ...(promptTokens !== null && nCtx && nCtx > 0
      ? { contextUtilization: Number((promptTokens / nCtx).toFixed(4)) }
      : {}),
    cacheN: timings?.cacheN ?? null,
    promptN: timings?.promptN ?? null,
    promptMs: timings?.promptMs ?? null,
    predictedN: timings?.predictedN ?? null,
    predictedMs: timings?.predictedMs ?? null,
  };
}
