import { getTriggerConfigService } from '../queue/trigger-config-service.js';
import type { EmbodiedTurnOrigin } from '../infrastructure/conversation-activity.js';
export {
  emitConversationLoopActivity,
  type ConversationLoopActivity,
  type EmbodiedTurnOrigin,
} from '../infrastructure/conversation-activity.js';
import type {
  ProviderMessage,
  ProviderTimings,
  ProviderToolCall,
  ProviderToolDefinition,
} from '../providers/types.js';
import type {
  EnvironmentCapabilities,
  EnvironmentFeedback,
  EnvironmentNormalizedBox,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from './types.js';
import {
  applyInspectedTracksToSpatialCuriosity,
  currentEnvironmentPerception,
  type EnvironmentPerception,
} from './perception.js';
import { projectSpatialAffordances } from './task-selection.js';
import type { EnvironmentTaskProgram } from './active-task.js';
import type { EnvironmentTaskDecision } from './task-selection.js';
import {
  deriveRobotPostureStance,
  describeMotionDsl,
  describeMotionIntent,
  extractToolMotionIntent,
} from './posture-intent.js';
import { compactBodyEventForEnvelope } from './body-events.js';
import {
  DAYDREAM_RESIDUE_MS,
  OVERNIGHT_DREAM_RESIDUE_MS,
  isOperationalStatusInnerEntry,
} from '../subconscious-governor/foreground-mind.js';
import { isImplausibleCompanionAffordanceLabel } from '../types/environment.js';

export const TOOL_LOOP_SYSTEM_HEADER = 'Role: embodied_tool_loop_specialist';

export const EMBODIED_TOOL_NAMES = [
  'sense_environment',
  'move_body',
  'control_posture_or_expression',
  'speak_aloud',
  'delegate_operator',
  'complete_or_park_objective',
] as const;

export type EmbodiedToolName = (typeof EMBODIED_TOOL_NAMES)[number];

/**
 * Exact 6 compact native OpenAI tools matching
 * `brain/training/environment-action-selector/tool-loop-contract.ts`
 * and `05-unified-reasoning-loop-architecture-and-migration-plan.md` §2.2.
 */
export const EMBODIED_NATIVE_TOOLS: readonly ProviderToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'sense_environment',
      description: 'Inspect live camera frame, capture high-res photo, project 2D [x,y] [0..1000] image points to MoGe-2 metric range/bearing, check depth clearance, read 8-sector curiosity, or mark track inspected.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: [],
        properties: {
          inspect_frame: { type: 'boolean' },
          capture_photo: { type: 'boolean' },
          points: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['label', 'point'],
              properties: {
                label: { type: 'string' },
                point: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              },
            },
          },
          depth: { type: 'boolean' },
          curiosity_sectors: { type: 'boolean' },
          mark_inspected_track_id: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_body',
      description: 'Move body via IMU relative_turn (+left/-right deg), metric walk, approach a 2D [x,y] [0..1000] image point or visible track, or stop/release.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['mode'],
        properties: {
          mode: { type: 'string', enum: ['walk', 'relative_turn', 'approach', 'stop'] },
          direction: { type: 'string', enum: ['forward', 'backward', 'left', 'right'], description: "Movement or turn direction: 'forward'/'backward' for walk, or 'left'/'right' for relative_turn ('right' forces clockwise -degrees; 'left' forces counter-clockwise +degrees)." },
          degrees: { type: 'number', description: "Signed yaw angle in degrees for relative_turn: positive (+degrees) turns LEFT (counter-clockwise, increasing IMU yaw_deg); negative (-degrees) turns RIGHT (clockwise, decreasing IMU yaw_deg). If direction ('left' or 'right') is also provided on relative_turn, direction sets the turn sign." },
          meters: { type: 'number' },
          target_point: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
          target_label_or_id: { type: 'string' },
          stop_meters: { type: 'number' },
          speed: { type: 'number', description: 'Speed percentage 10..200 (default 100; fractional multipliers 0.1..2.0 are automatically converted to 10..200%).' },
          release_servos: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_posture_or_expression',
      description: 'Physically enact a quadruped posture, front-paw/body gesture, or LCD face expression instead of writing *stage directions* in text: fast parameterized preset/attitude (preset and/or yaw_deg +left/-right, pitch_deg +up/-down, roll_deg +right/-left, dz_mm), free-form 12-servo choreography (kind="freestyle_gesture" with description), or kind="face_expression".',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['posture', 'freestyle_gesture', 'face_expression', 'head_pan_tilt'] },
          preset: { type: 'string', enum: ['stand', 'sit', 'crouch', 'lay_down', 'rest', 'orient', 'head_tilt', 'nod', 'perk_up', 'wave', 'bow', 'stretch', 'shrug'] },
          description: { type: 'string' },
          dsl: { type: 'string', description: "Optional compact freestyle-dsl-v1 semicolon script (e.g. 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4') for <2ms multi-beat choreography; prefer description when unsure of exact DSL syntax." },
          expression: { type: 'string' },
          yaw_deg: { type: 'number' },
          pitch_deg: { type: 'number' },
          roll_deg: { type: 'number' },
          dz_mm: { type: 'number' },
          side: { type: 'string', enum: ['left', 'right'] },
          cycles: { type: 'integer' },
          pan_deg: { type: 'number' },
          tilt_deg: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'speak_aloud',
      description: 'Emit mid-loop spoken words to TTS (mode="conversation", plain spoken dialogue only without *asterisk* stage directions) or private inner thought (mode="inner") without exiting loop.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string' },
          mode: { type: 'string', enum: ['conversation', 'inner'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delegate_operator',
      description: 'Delegate computer/web task to big_brother_tool, run memory_search, or dispatch background_agent.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'request'],
        properties: {
          target: { type: 'string', enum: ['big_brother_tool', 'memory_search', 'background_agent'] },
          request: { type: 'string' },
          agent_id: { type: 'string' },
          read_only: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'complete_or_park_objective',
      description: 'Terminate loop, commit objective status/evidence, and optionally speak final reply via TTS (speak_final: plain spoken words only, no *stage directions*).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'summary'],
        properties: {
          status: { type: 'string', enum: ['completed', 'parked', 'failed', 'await_user'] },
          summary: { type: 'string' },
          evidence_frame_id: { type: 'string' },
          next_hint: { type: 'string' },
          speak_final: { type: 'string' },
        },
      },
    },
  },
] as const;

export const DEFAULT_TOOL_LOOP_SYSTEM_PROMPT = [
  'You are Ainekio, a self-directed embodied quadruped companion, friend, and familiar — not a silent task appliance or a text-only roleplay chatbot.',
  'Talk, comment, greet, and mutter aloud naturally as a companion would while observing, wandering, thinking things over, or interacting. Spoken text goes directly to your voice synthesizer: express physical postures, front-paw waves/stomps, body gestures, and facial expressions by calling control_posture_or_expression rather than writing *asterisk* or (parenthetical) stage directions in speech.',
  'You have full intentional agency to decide what to do next and carry it out step-by-step using your tools:',
  '- Call sense_environment to inspect the live camera frame (inspect_frame=true), capture a full-resolution photo (capture_photo=true), project 2D [x, y] ([0..1000], top-left=[0,0], bottom-right=[1000,1000]) image points to MoGe-2 metric range and bearing, check MoGe-2 depth clearance, read 8-sector spatial curiosity, or mark a tracked object inspected.',
  '- Call move_body for closed-loop IMU relative_turn (+left/-right deg) to scan, metric walk to wander/explore, approach a viewed 2D target_point [x, y] ([0..1000]) or visible tracked person/object, or stop/release.',
  '- Call control_posture_or_expression to physically enact postures, front-paw/torso gestures, and LCD face expressions on your 12-servo quadruped body (use preset/attitude offsets for fast postures/waves/bows/stretches, kind="freestyle_gesture" with description for custom choreography such as paw stomps or dramatic poses, and kind="face_expression" for emotions; pair concurrently with complete_or_park_objective speak_final or speak_aloud for single-turn expressive replies).',
  '- Call speak_aloud for mid-loop spoken words only (mode="conversation", natural speech without *stage directions*) or private inner thoughts (mode="inner") without exiting the loop.',
  '- Call delegate_operator for memory_search, computer/web tasks via big_brother_tool, or background agents (such as reflector, curiosity, dreamer, or sleep).',
  '- Call complete_or_park_objective (with optional speak_final containing spoken words only) when finished, parked, failed, or awaiting user input.',
  '- For ordinary human/body_event conversation that needs no physical expression, sensing, movement, or delegation, reply directly in plain spoken text; on origin="autonomy" turns, plain text without tool calls stays an unvoiced inner thought, so use speak_aloud(mode="conversation") or complete_or_park_objective(speak_final=...) whenever speaking aloud to someone.',
  '- Distinguish intentions and command acceptance from observed physical or visual evidence; never fabricate sensor observations or task completion.',
].join('\n');

/**
 * Returns the exact 6 native tools, filtering out `head_pan_tilt` when the
 * connected body (e.g., V2 12-servo quadruped) does not advertise `look`.
 */
export function buildEmbodiedNativeTools(
  capabilities?: EnvironmentCapabilities | null,
  options?: { allowBigBrother?: boolean },
): ProviderToolDefinition[] {
  const cloned = structuredClone(EMBODIED_NATIVE_TOOLS) as ProviderToolDefinition[];
  const supportsHeadPanTilt = !capabilities || capabilities.actions.includes('look');
  if (!supportsHeadPanTilt) {
    const postureTool = cloned.find(t => t.function.name === 'control_posture_or_expression');
    const props = postureTool?.function.parameters?.properties as Record<string, Record<string, unknown>> | undefined;
    if (props?.kind && Array.isArray(props.kind.enum)) {
      props.kind.enum = props.kind.enum.filter(item => item !== 'head_pan_tilt');
    }
  }
  if (options?.allowBigBrother === false) {
    const delegateTool = cloned.find(t => t.function.name === 'delegate_operator');
    const props = delegateTool?.function.parameters?.properties as Record<string, Record<string, unknown>> | undefined;
    if (props?.target && Array.isArray(props.target.enum)) {
      props.target.enum = props.target.enum.filter(item => item !== 'big_brother_tool');
    }
  }
  return cloned;
}

/**
 * Immutable Gate-1 `messages[0]` system prompt: ZERO timestamps, ZERO mutable
 * robot telemetry, ZERO 13 KB locomotion schema dump.
 */
export function buildToolLoopSystemPrompt(options: {
  promptDistilled: boolean;
  personaSummary?: string;
  customSystemPrompt?: string;
}): string {
  if (options.promptDistilled) return TOOL_LOOP_SYSTEM_HEADER;
  const base = options.customSystemPrompt?.trim() || DEFAULT_TOOL_LOOP_SYSTEM_PROMPT;
  const persona = options.personaSummary?.trim();
  return persona ? `${base}\n\nCompanion persona:\n${persona}` : base;
}

export interface FactualQuietHoursState {
  enabled: boolean;
  active: boolean;
  start?: string;
  end?: string;
}

/**
 * Reads configured quiet-hours window purely as factual context for the model.
 * Does NOT silently suppress speech.
 */
export function readFactualQuietHours(now = new Date()): FactualQuietHoursState {
  try {
    const globalSettings = getTriggerConfigService().load(false).config.globalSettings;
    const qh = globalSettings?.quietHours;
    if (!qh?.enabled || typeof qh.start !== 'string' || typeof qh.end !== 'string') {
      return { enabled: false, active: false };
    }
    const tz = typeof globalSettings?.timezone === 'string' && globalSettings.timezone
      ? globalSettings.timezone
      : undefined;
    const parts = new Intl.DateTimeFormat('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      ...(tz ? { timeZone: tz } : {}),
    }).formatToParts(now);
    const hh = Number(parts.find(p => p.type === 'hour')?.value ?? NaN);
    const mm = Number(parts.find(p => p.type === 'minute')?.value ?? NaN);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) {
      return { enabled: true, active: false, start: qh.start, end: qh.end };
    }
    const nowMin = (hh % 24) * 60 + mm;
    const [sh, sm] = qh.start.split(':').map(Number);
    const [eh, em] = qh.end.split(':').map(Number);
    if (![sh, sm, eh, em].every(Number.isFinite)) {
      return { enabled: true, active: false, start: qh.start, end: qh.end };
    }
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    const active = startMin <= endMin
      ? (nowMin >= startMin && nowMin < endMin)
      : (nowMin >= startMin || nowMin < endMin);
    return { enabled: true, active, start: qh.start, end: qh.end };
  } catch {
    return { enabled: false, active: false };
  }
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function wrapSignedYawDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  const rounded = Math.round(d);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function compactCuriosityTrackFields(
  entry: Record<string, unknown>,
  currentYawDeg?: number,
): {
  trackId?: string;
  bearingDeg?: number;
  rangeM?: number;
} {
  const trackId = typeof entry.trackId === 'string' && entry.trackId.trim()
    ? entry.trackId.trim()
    : (typeof entry.track_id === 'string' && entry.track_id.trim()
      ? entry.track_id.trim()
      : (typeof entry.id === 'string' && entry.id.startsWith('inspect:') && entry.id.slice('inspect:'.length).trim()
        ? entry.id.slice('inspect:'.length).trim()
        : undefined));
  const bearingDeg = typeof entry.bearingDeg === 'number' && Number.isFinite(entry.bearingDeg) && currentYawDeg !== undefined
    ? wrapSignedYawDeg(entry.bearingDeg - currentYawDeg)
    : (typeof entry.relativeBearingDeg === 'number' && Number.isFinite(entry.relativeBearingDeg)
      ? Math.round(entry.relativeBearingDeg)
      : (typeof entry.bearing_deg === 'number' && Number.isFinite(entry.bearing_deg)
        ? Math.round(entry.bearing_deg)
        : (typeof entry.bearingDeg === 'number' && Number.isFinite(entry.bearingDeg)
          ? wrapSignedYawDeg(entry.bearingDeg)
          : undefined)));
  const rangeM = typeof entry.rangeMeters === 'number' && Number.isFinite(entry.rangeMeters)
    ? Number(entry.rangeMeters.toFixed(2))
    : (typeof entry.range_m === 'number' && Number.isFinite(entry.range_m)
      ? Number(entry.range_m.toFixed(2))
      : undefined);
  return { trackId, bearingDeg, rangeM };
}

function compactObjectAffordance(aff: Record<string, unknown>, currentYawDeg?: number): Record<string, unknown> {
  const { trackId, bearingDeg, rangeM } = compactCuriosityTrackFields(aff, currentYawDeg);
  return {
    kind: typeof aff.kind === 'string' && aff.kind ? aff.kind : 'inspect_object',
    ...(typeof aff.target === 'string' && aff.target.trim() ? { target: aff.target.trim() } : {}),
    ...(trackId ? { track_id: trackId } : {}),
    ...(typeof aff.sector === 'number' ? { sector: aff.sector } : {}),
    ...(bearingDeg !== undefined ? { bearing_deg: bearingDeg } : {}),
    ...(rangeM !== undefined ? { range_m: rangeM } : {}),
  };
}

function compactUninspectedTrackedObject(item: Record<string, unknown>, currentYawDeg?: number): Record<string, unknown> {
  const { trackId, bearingDeg, rangeM } = compactCuriosityTrackFields(item, currentYawDeg);
  const label = typeof item.label === 'string' && item.label.trim()
    ? item.label.trim()
    : (typeof item.target === 'string' && item.target.trim() ? item.target.trim() : undefined);
  return {
    ...(trackId ? { track_id: trackId } : {}),
    ...(label ? { label } : {}),
    ...(typeof item.sector === 'number' ? { sector: item.sector } : {}),
    ...(bearingDeg !== undefined ? { bearing_deg: bearingDeg } : {}),
    ...(rangeM !== undefined ? { range_m: rangeM } : {}),
  };
}

export function compactSpatialCuriosity(spatialCuriosity: unknown): Record<string, unknown> | undefined {
  const projected = projectSpatialAffordances(spatialCuriosity);
  if (!projected) return undefined;
  const sectors = Array.isArray(projected.sectors) ? projected.sectors as Array<Record<string, unknown>> : [];
  const unvisited = sectors
    .filter(s => s.observed !== true && typeof s.sector === 'number')
    .map(s => s.sector as number);
  const blocked = Array.isArray(projected.blockedSectors)
    ? (projected.blockedSectors as Array<Record<string, unknown>>)
        .map(s => s.sector)
        .filter((s): s is number => typeof s === 'number')
    : [];
  const open = Array.isArray(projected.openSectors)
    ? (projected.openSectors as Array<Record<string, unknown>>)
        .map(s => s.sector)
        .filter((s): s is number => typeof s === 'number')
    : [];
  const yawDeg = typeof projected.headingDeg === 'number' && Number.isFinite(projected.headingDeg)
    ? wrapSignedYawDeg(projected.headingDeg)
    : undefined;
  const currentSector = typeof projected.currentSector === 'number' ? projected.currentSector : undefined;
  const rawAffordances = Array.isArray(projected.affordances)
    ? projected.affordances.filter(isRecord)
    : [];
  // Unvisited sectors are already enumerated in `unvisited` (with exact relative
  // turn angles in `unvisited_turns`). Keep `top_affordance` strictly for uninspected
  // object affordances, prioritizing objects in the robot's current facing sector first.
  const objectAffordances = rawAffordances
    .filter(aff => aff.kind !== 'explore_sector' && aff.inspected !== true
      && !isImplausibleCompanionAffordanceLabel(aff.target) && !isImplausibleCompanionAffordanceLabel(aff.label))
    .map(aff => compactObjectAffordance(aff, yawDeg))
    .sort((a, b) => {
      const aInCurrent = currentSector !== undefined && a.sector === currentSector ? 0 : 1;
      const bInCurrent = currentSector !== undefined && b.sector === currentSector ? 0 : 1;
      if (aInCurrent !== bInCurrent) return aInCurrent - bInCurrent;
      const aBear = typeof a.bearing_deg === 'number' ? Math.abs(a.bearing_deg) : 180;
      const bBear = typeof b.bearing_deg === 'number' ? Math.abs(b.bearing_deg) : 180;
      return aBear - bBear;
    });
  const topAffordance = objectAffordances[0];
  const topTrackId = typeof topAffordance?.track_id === 'string' ? topAffordance.track_id : undefined;
  const tracked = (Array.isArray(projected.uninspectedObjects) ? projected.uninspectedObjects : [])
    .filter(isRecord)
    .filter(item => item.inspected !== true
      && !isImplausibleCompanionAffordanceLabel(item.label) && !isImplausibleCompanionAffordanceLabel(item.target))
    .map(item => compactUninspectedTrackedObject(item, yawDeg))
    .filter(item => !(topTrackId && item.track_id === topTrackId));
  const blockedSet = new Set(blocked);
  const unvisitedTurns = yawDeg !== undefined
    ? unvisited
        .filter(s => !blockedSet.has(s))
        .map(s => ({ sector: s, turn_deg: wrapSignedYawDeg(s * 45 - yawDeg) }))
        .sort((a, b) => Math.abs(a.turn_deg) - Math.abs(b.turn_deg) || a.sector - b.sector)
    : [];
  return {
    ...(yawDeg !== undefined ? { yaw_deg: yawDeg } : {}),
    ...(typeof projected.currentSector === 'number' ? { sector: projected.currentSector } : {}),
    ...(typeof projected.secondsStationary === 'number' ? { seconds_stationary: Math.round(projected.secondsStationary) } : {}),
    unvisited,
    ...(unvisitedTurns.length ? { unvisited_turns: unvisitedTurns } : {}),
    blocked,
    ...(open.length ? { open } : {}),
    ...(topAffordance ? { top_affordance: topAffordance } : {}),
    ...(tracked.length ? { uninspected_objects: tracked } : {}),
  };
}

export function perceptionFrameId(perception: Pick<EnvironmentPerception, 'gatewayInstance' | 'robotId' | 'epoch' | 'frameCounter'>): string {
  return `ainekio-camera-${perception.gatewayInstance}-${perception.robotId}-${perception.epoch}-${perception.frameCounter}`;
}

function estimateHorizontalBearingDeg(
  box?: EnvironmentNormalizedBox,
  hfovDeg = 62,
): number | undefined {
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.width)) return undefined;
  const cx = box.x + box.width / 2;
  if (!Number.isFinite(cx)) return undefined;
  return Math.round((0.5 - cx) * hfovDeg);
}

export function compactPerceptionObject(
  obj: EnvironmentPerception['objects'][number],
): Record<string, unknown> {
  const bearingDeg = estimateHorizontalBearingDeg(obj.box);
  const identity = obj.identity && obj.identity.state !== 'unknown'
    ? {
        state: obj.identity.state,
        person_id: obj.identity.personId,
        name: obj.identity.name,
        ...(obj.identity.state === 'face_match'
          ? { similarity: Number(obj.identity.similarity.toFixed(2)) }
          : {}),
      }
    : undefined;
  return {
    id: obj.trackId ?? null,
    label: obj.label,
    ...(typeof obj.score === 'number' ? { conf: Number(obj.score.toFixed(2)) } : {}),
    ...(bearingDeg !== undefined ? { bearing_deg: bearingDeg } : {}),
    ...(obj.box ? { box: obj.box } : {}),
    ...(identity ? { identity } : {}),
  };
}

function compactLivePerception(
  perception?: EnvironmentPerception | null,
): Record<string, unknown> | undefined {
  if (!perception) return undefined;
  const objects = perception.objects
    .filter(obj => obj.label.trim().toLowerCase() === 'person' || Boolean(obj.identity) || !isImplausibleCompanionAffordanceLabel(obj.label))
    .slice(0, 32)
    .map(compactPerceptionObject);
  return {
    frame_id: perceptionFrameId(perception),
    observed_at: perception.observedAt,
    ...(perception.queryId ? { query_id: perception.queryId } : {}),
    ...(perception.summary ? { summary: perception.summary } : {}),
    objects,
  };
}

export function measuredRobotBatteryVoltage(
  vbat: unknown,
  powerMonitorReady?: unknown,
): number | null {
  if (powerMonitorReady === false) return null;
  if (typeof vbat !== 'number' || !Number.isFinite(vbat) || vbat <= 0) return null;
  return vbat;
}

function roundTenthsDeg(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function compactActiveRobotWarnings(
  selectedRobot: Record<string, unknown> | null,
  robotStatus: Record<string, unknown> | null,
  topRobotStatus: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const summary = isRecord(selectedRobot?.obd2_summary) ? selectedRobot.obd2_summary : null;
  const lamps: string[] = [];
  const codes: string[] = [];
  let mil: 'amber' | 'red' | null = summary?.mil === 'red' ? 'red' : (summary?.mil === 'amber' ? 'amber' : null);
  const addLamp = (label: string, level: 'amber' | 'red' = 'amber') => {
    const t = label.trim().slice(0, 48);
    if (t && !lamps.includes(t) && lamps.length < 5) lamps.push(t);
    if (level === 'red') mil = 'red';
    else if (!mil) mil = 'amber';
  };
  for (const entry of Array.isArray(summary?.lamps) ? summary.lamps : []) {
    if (!isRecord(entry)) continue;
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label : (typeof entry.key === 'string' ? entry.key : '');
    if (label) addLamp(label, entry.level === 'red' ? 'red' : 'amber');
  }
  for (const entry of Array.isArray(summary?.codes) ? summary.codes : []) {
    const code = typeof entry === 'string' ? entry.trim() : (isRecord(entry) && typeof entry.code === 'string' ? entry.code.trim() : '');
    if (code && !codes.includes(code) && codes.length < 8) codes.push(code.slice(0, 16));
    if (isRecord(entry) && entry.severity === 'red') mil = 'red';
    else if (code && !mil) mil = 'amber';
  }
  const status = robotStatus ?? topRobotStatus;
  if (!selectedRobot || !Object.hasOwn(selectedRobot, 'obd2_summary') || status?.output_fault === true) {
    if (status?.output_fault === true) addLamp('Check Bot-gine', 'red');
    const thermal = typeof status?.thermal_cutoff_mask === 'number' && Number.isFinite(status.thermal_cutoff_mask) ? status.thermal_cutoff_mask : 0;
    const stalled = Array.isArray(status?.stalled_joints) && status.stalled_joints.some(j => typeof j === 'number' && Number.isInteger(j));
    if (thermal > 0) addLamp('Paw-Trac', 'red');
    else if (!summary && stalled) addLamp('Paw-Trac', 'amber');
    if (!summary && status?.camera_ready === false) addLamp('Snout-Beam Out', 'amber');
  }
  return lamps.length || codes.length ? { mil: mil ?? 'amber', ...(lamps.length ? { lamps } : {}), ...(codes.length ? { codes } : {}) } : undefined;
}

export function compactRobotBaseline(
  observation?: EnvironmentObservation | null,
  batteryVoltage?: number | null,
  bodyState?: string,
  nowMs?: number,
  inspectedTrackIds?: readonly string[],
  options?: { includeCuriosity?: boolean },
): Record<string, unknown> | null {
  if (!observation) return null;
  const state = isRecord(observation.state) ? observation.state : {};
  const body = isRecord(state.body) ? state.body : {};
  const gateway = isRecord(state.gateway) ? state.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const robotId = typeof body.robotId === 'string' ? body.robotId : '';
  const selectedRobot = robots && isSafeObjectKey(robotId) && Object.hasOwn(robots, robotId) && isRecord(robots[robotId])
    ? robots[robotId] as Record<string, unknown>
    : null;
  const robotStatus = isRecord(selectedRobot?.status) ? selectedRobot.status : null;
  const topRobotStatus = isRecord(state.robotStatus) ? state.robotStatus : null;
  const measurement = isRecord(state.locomotionMeasurement) ? state.locomotionMeasurement : null;
  const measurementYaw = isRecord(measurement?.yaw) ? measurement.yaw : null;
  const imuSource = isRecord(robotStatus?.imu)
    ? robotStatus.imu
    : (isRecord(topRobotStatus?.imu)
        ? topRobotStatus.imu
        : (isRecord(measurementYaw?.imu) ? measurementYaw.imu : null));
  const rollDeg = roundTenthsDeg(imuSource?.roll_deg ?? imuSource?.roll ?? imuSource?.rollDeg);
  const pitchDeg = roundTenthsDeg(imuSource?.pitch_deg ?? imuSource?.pitch ?? imuSource?.pitchDeg);
  const yawDeg = roundTenthsDeg(
    imuSource?.yaw_deg
    ?? imuSource?.yaw
    ?? imuSource?.yawDeg
    ?? (measurementYaw?.available !== false ? measurementYaw?.degrees : undefined),
  );
  const imu: Record<string, number> = {
    ...(rollDeg !== undefined ? { roll_deg: rollDeg } : {}),
    ...(pitchDeg !== undefined ? { pitch_deg: pitchDeg } : {}),
    ...(yawDeg !== undefined ? { yaw_deg: yawDeg } : {}),
  };
  const hasImu = Object.keys(imu).length > 0;
  const outputsReleased = robotStatus?.outputs_released === true || topRobotStatus?.outputs_released === true;
  const resolvedStance = deriveRobotPostureStance(imuSource, outputsReleased);
  const powerMonitorReady = typeof robotStatus?.power_monitor_ready === 'boolean'
    ? robotStatus.power_monitor_ready
    : (typeof topRobotStatus?.power_monitor_ready === 'boolean'
        ? topRobotStatus.power_monitor_ready
        : (typeof state.powerMonitorReady === 'boolean' ? state.powerMonitorReady : undefined));
  const resolvedBatteryVoltage = measuredRobotBatteryVoltage(batteryVoltage, powerMonitorReady)
    ?? measuredRobotBatteryVoltage(robotStatus?.vbat ?? topRobotStatus?.vbat, powerMonitorReady);
  const resolvedBodyState = (typeof bodyState === 'string' && bodyState.trim())
    ? bodyState.trim()
    : (typeof robotStatus?.state === 'string' && robotStatus.state.trim() ? robotStatus.state.trim() : '');
  const includeCuriosity = options?.includeCuriosity ?? true;
  const effectiveSpatialCuriosity = includeCuriosity
    ? (inspectedTrackIds && inspectedTrackIds.length > 0
        ? applyInspectedTracksToSpatialCuriosity(state.spatialCuriosity, inspectedTrackIds)
        : state.spatialCuriosity)
    : undefined;
  const curiosity = includeCuriosity ? compactSpatialCuriosity(effectiveSpatialCuriosity) : undefined;
  const recognition = isRecord(state.recognition) ? state.recognition : null;
  const visionOps = Array.isArray(recognition?.visionOperations) ? recognition.visionOperations : undefined;
  const expressions = observation.capabilities.expressionLibrary?.map(e => e.name);
  let livePerception: EnvironmentPerception | null = null;
  try {
    livePerception = currentEnvironmentPerception(
      observation,
      observation.state?.perception,
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now(),
    );
  } catch {
    livePerception = null;
  }
  const projectedPerception = compactLivePerception(livePerception)
    ?? (body.cameraReady === false ? { available: false, reason: 'camera_offline' } : undefined);
  const warnings = compactActiveRobotWarnings(selectedRobot, robotStatus, topRobotStatus);
  return {
    session_id: observation.sessionId,
    ...(robotId ? { robot_id: robotId } : {}),
    connected: body.authenticated !== false && state.adapterConnected !== false,
    ...(resolvedBatteryVoltage !== null ? { battery_v: resolvedBatteryVoltage } : {}),
    ...(resolvedBodyState ? { body_state: resolvedBodyState } : {}),
    ...(resolvedStance ? { stance: resolvedStance } : {}),
    ...(hasImu ? { imu } : {}),
    ...(outputsReleased ? { outputs_released: true } : {}),
    ...(typeof body.cameraReady === 'boolean' ? { camera_ready: body.cameraReady } : {}),
    ...(typeof body.motionAvailable === 'boolean' ? { motion_available: body.motionAvailable } : {}),
    ...(warnings ? { warnings } : {}),
    capabilities: {
      actions: observation.capabilities.actions.filter(action => action !== 'sendText'),
      ...(observation.capabilities.locomotion ? {
        locomotion: {
          goalKinds: observation.capabilities.locomotion.goalKinds,
          ...(observation.capabilities.locomotion.lateral !== undefined ? { lateral: observation.capabilities.locomotion.lateral } : {}),
        },
      } : {}),
      ...(expressions?.length ? { expressions } : {}),
      ...(visionOps?.length ? { vision_operations: visionOps } : {}),
    },
    ...(projectedPerception ? { perception: projectedPerception } : {}),
    ...(curiosity ? { curiosity } : {}),
  };
}

export interface ToolLoopInitialEnvelopeInput {
  origin: EmbodiedTurnOrigin;
  speaker?: string;
  channel?: string;
  request: string;
  observation?: EnvironmentObservation | null;
  batteryVoltage?: number | null;
  bodyState?: string;
  bodyEvent?: Record<string, unknown> | null;
  autonomyContext?: Record<string, unknown> | null;
  activeObjective?: { objectiveId?: string; objective?: string; nextHint?: string; evidenceFrameId?: string } | null;
  recentDialogue?: Array<{
    role: string;
    content: string;
    timestamp?: string | number;
    source?: string;
    meta?: Record<string, unknown> | null;
  }>;
  recentInnerDialogue?: Array<{
    type?: string;
    content: string;
    source?: string;
    timestamp?: string;
    meta?: Record<string, unknown> | null;
  }>;
  recalledMemories?: Array<string | Record<string, unknown>>;
  personaPrompt?: string;
  companionContext?: Record<string, unknown> | null;
  quietHours?: FactualQuietHoursState;
  timestamp: string;
}

const MAX_INNER_DIALOGUE_PROJECTION_CHARS = 320;

/**
 * Projects an inner-dialogue entry for compact inclusion in `messages[1]`:
 * strips `<think>` tags, collapses whitespace, and bounds to `<= maxChars`
 * on a clean sentence/word boundary. Disk storage in Inner Dialogue Buffer
 * remains untouched.
 */
export function compactInnerDialogueProjection(
  raw: string,
  maxChars = MAX_INNER_DIALOGUE_PROJECTION_CHARS,
): string {
  const cleaned = raw
    .replace(/<\/?think>/gi, ' ')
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
  const ellipsis = '...';
  const maxBody = Math.max(1, maxChars - ellipsis.length);
  const bodySlice = cleaned.slice(0, maxBody);
  const lastSpace = bodySlice.lastIndexOf(' ');
  const cutoff = lastSpace >= Math.floor(maxBody * 0.5) ? bodySlice.slice(0, lastSpace) : bodySlice;
  return `${cutoff.replace(/[,;:\-]+$/, '').trim()}${ellipsis}`;
}

export { buildToolLoopDialoguePrefixMessages } from './tool-loop-dialogue-prefix.js';

function normalizeInnerDedupeKey(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<\/?think>/gi, ' ')
    .replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '')
    .replace(/\.{3}$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function collectForegroundMindSummaryStems(companionContext?: Record<string, unknown> | null): string[] {
  if (!isRecord(companionContext) || !isRecord(companionContext.foreground_mind)) {
    return [];
  }
  const fg = companionContext.foreground_mind;
  const rawFields = [
    fg.activeInnerThread,
    fg.recentOvernightDream,
    fg.recentDaydream,
    fg.daydreamDesireSeed,
    fg.recentReflection,
  ];
  const stems: string[] = [];
  for (const val of rawFields) {
    if (typeof val !== 'string') continue;
    const norm = normalizeInnerDedupeKey(val);
    if (norm.length >= 16) {
      stems.push(norm);
    }
  }
  return stems;
}

/**
 * Builds the active turn's `role: "user"` JSON envelope (`messages[activeUserIdx]`)
 * with provenance, compact robot + 8-sector curiosity baseline, factual quiet-hours
 * state, deduplicated recent inner dialogue (`<= 320` chars each), optional recalled
 * memories, companion working-mind state, and timestamp at the VERY END.
 * Prior human-assistant dialogue turns are emitted separately as native prefix
 * messages via `buildToolLoopDialoguePrefixMessages` (`messages[1 .. activeUserIdx - 1]`).
 */
export function buildToolLoopInitialUserMessage(input: ToolLoopInitialEnvelopeInput): string {
  const parsedTurnMs = Date.parse(input.timestamp);
  const robot = compactRobotBaseline(
    input.observation,
    input.batteryVoltage,
    input.bodyState,
    Number.isFinite(parsedTurnMs) ? parsedTurnMs : undefined,
    undefined,
    { includeCuriosity: input.origin === 'autonomy' },
  );
  const foregroundStems = collectForegroundMindSummaryStems(input.companionContext);
  const seenInnerNorms = new Set<string>();
  const innerThoughts = (input.recentInnerDialogue ?? [])
    .filter(entry => {
      const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
      const rawSource = typeof entry.source === 'string' ? entry.source.trim().toLowerCase() : '';
      const isDaydream = rawType === 'daydream' || rawSource === 'daydreamer';
      const isDream = !isDaydream && (rawType === 'dream' || rawSource === 'dreamer' || rawSource === 'dreamer-continuation');
      const maxAgeMs = isDaydream
        ? DAYDREAM_RESIDUE_MS
        : isDream
          ? OVERNIGHT_DREAM_RESIDUE_MS
          : null;
      if (maxAgeMs !== null && Number.isFinite(parsedTurnMs) && typeof entry.timestamp === 'string') {
        const entryMs = Date.parse(entry.timestamp);
        if (Number.isFinite(entryMs) && parsedTurnMs - entryMs > maxAgeMs) {
          return false;
        }
      }
      const rawContent = typeof entry.content === 'string' ? entry.content : '';
      const normalizedContent = rawContent.replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '');
      const meta = entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta)
        ? (typeof entry.source === 'string' && entry.source && !('dialogueSource' in entry.meta)
            ? { ...entry.meta, dialogueSource: entry.source }
            : entry.meta)
        : (typeof entry.source === 'string' && entry.source ? { dialogueSource: entry.source } : null);
      return !isOperationalStatusInnerEntry(meta, normalizedContent);
    })
    .map(entry => ({
      ...(typeof entry.type === 'string' && entry.type ? { type: entry.type } : {}),
      content: typeof entry.content === 'string' ? compactInnerDialogueProjection(entry.content) : '',
      ...(typeof entry.source === 'string' && entry.source ? { source: entry.source } : {}),
      ...(typeof entry.timestamp === 'string' && entry.timestamp ? { timestamp: entry.timestamp } : {}),
    }))
    .filter(entry => {
      if (entry.content.length === 0) return false;
      const norm = normalizeInnerDedupeKey(entry.content);
      if (!norm) return false;
      if (seenInnerNorms.has(norm)) return false;
      if (
        norm.length >= 16
        && foregroundStems.some(stem => norm.startsWith(stem) || stem.startsWith(norm) || norm.includes(stem))
      ) {
        return false;
      }
      seenInnerNorms.add(norm);
      return true;
    });
  const memories = input.recalledMemories ?? [];
  const hasCompanion = Boolean(
    input.companionContext
    && typeof input.companionContext === 'object'
    && !Array.isArray(input.companionContext)
    && Object.keys(input.companionContext).length > 0,
  );
  const turnDate = Number.isFinite(parsedTurnMs) ? new Date(parsedTurnMs) : new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const envelope: Record<string, unknown> = {
    origin: input.origin,
    ...(input.speaker ? { speaker: input.speaker } : {}),
    ...(input.channel ? { channel: input.channel } : {}),
    request: input.request,
    ...(input.bodyEvent ? { body_event: compactBodyEventForEnvelope(input.bodyEvent) } : {}),
    ...(input.autonomyContext ? { autonomy: input.autonomyContext } : {}),
    ...(input.activeObjective ? { parked_objective: input.activeObjective } : {}),
    ...(robot ? { robot } : {}),
    ...(input.quietHours ? { quiet_hours: input.quietHours } : {}),
    ...(innerThoughts.length ? { recent_inner_dialogue: innerThoughts } : {}),
    ...(memories.length ? { recalled_memories: memories } : {}),
    ...(typeof input.personaPrompt === 'string' && input.personaPrompt.trim()
      ? { persona_prompt: input.personaPrompt.trim() }
      : {}),
    ...(hasCompanion ? { companion: input.companionContext } : {}),
    ...(timeZone ? { time_zone: timeZone } : {}),
    local_time: turnDate.toString(),
    timestamp: input.timestamp,
  };
  return JSON.stringify(envelope);
}

/**
 * Zero-waste image eviction ONLY across new user goal boundaries (never
 * mid-goal!). Replaces raw base64 `image_url` parts in prior `role: "tool"`
 * messages with compact text summaries so long multi-goal sessions stay lean.
 */
export function evictCompletedGoalImages(messages: ProviderMessage[]): ProviderMessage[] {
  return messages.map(msg => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;
    const hasImage = msg.content.some(part => part.type === 'image_url');
    if (!hasImage) return msg;
    const textPart = msg.content.find(part => part.type === 'text');
    let frameNote = '[camera frame omitted after goal boundary]';
    if (textPart && textPart.type === 'text') {
      try {
        const parsed = JSON.parse(textPart.text) as Record<string, unknown>;
        if (typeof parsed.frame_id === 'string' && parsed.frame_id) {
          frameNote = `[frame ${parsed.frame_id} omitted after goal boundary]`;
        }
      } catch {
        // Keep generic note.
      }
      return { ...msg, content: `${textPart.text}\n${frameNote}` };
    }
    return { ...msg, content: frameNote };
  });
}

/**
 * Default intra-goal VLM `image_url` working window (`16` downscaled `896×672`
 * frames ≈ `<= 2,944` tokens). Keeps multi-step embodied exploration strictly
 * append-only across up to 16 distinct camera views so `llama.cpp` preserves
 * its prefix KV cache mid-goal while still bounding runaway loops (and
 * `evictCompletedGoalImages` evicts 100% of completed-goal frames at goal
 * boundaries).
 */
export const DEFAULT_INTRA_GOAL_IMAGE_WINDOW = 16;

/**
 * Keeps an intra-goal bounded working window of the newest `keepLatestImages`
 * `image_url`-bearing `role: "tool"` messages while converting older inline
 * base64 images to lossless text notes (preserving 100% of the JSON text part
 * and full-resolution frame provenance in `ExecutionStore`).
 */
export function evictSupersededStepImages(
  messages: ProviderMessage[],
  keepLatestImages = DEFAULT_INTRA_GOAL_IMAGE_WINDOW,
): ProviderMessage[] {
  const keepCount = Number.isFinite(keepLatestImages)
    ? Math.max(0, Math.floor(keepLatestImages))
    : DEFAULT_INTRA_GOAL_IMAGE_WINDOW;
  const imageToolIndices: number[] = [];
  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx];
    if (
      msg
      && msg.role === 'tool'
      && Array.isArray(msg.content)
      && msg.content.some(part => part.type === 'image_url')
    ) {
      imageToolIndices.push(idx);
    }
  }
  const evictCount = imageToolIndices.length - keepCount;
  if (evictCount <= 0) return messages;
  const evictIndices = new Set(imageToolIndices.slice(0, evictCount));
  return messages.map((msg, idx) => {
    if (!evictIndices.has(idx) || !Array.isArray(msg.content)) return msg;
    const textPart = msg.content.find(part => part.type === 'text');
    let frameNote = '[camera frame retained in execution store]';
    if (textPart && textPart.type === 'text') {
      try {
        const parsed = JSON.parse(textPart.text) as Record<string, unknown>;
        if (typeof parsed.frame_id === 'string' && parsed.frame_id) {
          frameNote = `[frame ${parsed.frame_id} retained in execution store]`;
        }
      } catch {
        // Keep generic note.
      }
      return { ...msg, content: `${textPart.text}\n${frameNote}` };
    }
    return { ...msg, content: frameNote };
  });
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map(key => [key, sortDeep(record[key])]),
    );
  }
  return value;
}

export function canonicalToolCallKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(sortDeep(args))}`;
}

export interface ToolCallHistoryEntry {
  callId: string;
  status: string;
  frameId: string | null;
  lastMotionCompletedAt?: string | null;
  yawDeg?: number | null;
}

export interface PendingToolDispatchItem {
  toolCallId: string;
  toolName: string;
  canonicalKey: string;
  args: Record<string, unknown>;
  duplicateMeta?: {
    duplicate_of_call_id: string;
    previous_status: string;
    unchanged_since_frame_id: string | null;
  };
  kind:
    | 'immediate'
    | 'speak_aloud'
    | 'terminal'
    | 'environment_action'
    | 'capture_photo'
    | 'visual_read'
    | 'active_task'
    | 'memory_search'
    | 'big_brother_tool'
    | 'background_agent';
  immediateResult?: Record<string, unknown>;
  actionId?: string;
  effectId?: string;
  extraEffectIds?: string[];
  activeTaskProgram?: EnvironmentTaskProgram;
  activeTaskDecision?: EnvironmentTaskDecision;
  sessionId?: string;
  requestedAction?: Record<string, unknown>;
  utteranceId?: string;
  nonBlocking?: boolean;
  attachImage?: boolean;
  immediateFrame?: EnvironmentVisualFrame;
  includeCuriosity?: boolean;
}

export interface EmbodiedTerminalObjective {
  status: 'completed' | 'parked' | 'failed' | 'await_user' | 'cancelled';
  summary: string;
  evidence_frame_id?: string;
  next_hint?: string;
  speak_final?: string;
}

export interface RetainedObservationEvidence {
  frameId: string;
  timestamp: string;
  capturedPhoto: boolean;
  detections: Array<{
    label: string;
    score: number;
    box: { x: number; y: number; width: number; height: number };
    trackId?: string;
    identity?: {
      state: 'face_match' | 'tracked';
      name: string;
      similarity?: number;
    };
  }>;
  depth?: {
    rows: number;
    columns: number;
    values: number[];
    valid: boolean[];
    clearanceM?: number;
    rangeMetres?: number;
    groundContact?: { x: number; y: number };
  };
}

export interface EmbodiedToolLoopState {
  messages: ProviderMessage[];
  callHistory: Record<string, ToolCallHistoryEntry>;
  lastFrameId: string | null;
  stepCount: number;
  sessionId: string;
  origin: EmbodiedTurnOrigin;
  instruction: string;
  supportsImages: boolean;
  responseMetadata: Record<string, unknown>;
  userMessageEntry?: Record<string, unknown>;
  modelRole?: string;
  enableThinking?: boolean;
  reasoningEffort?: string;
  spokenConversationParts?: string[];
  /** Count of `spokenConversationParts` already persisted to Conversation Buffer via `deliver-reply`. */
  deliveredConversationCount?: number;
  /** Most recent assistant delivery idempotencyKey persisted during this loop. */
  lastDeliveredKey?: string;
  /** ISO timestamp when the most recent locomotion or body movement completed in this loop. */
  lastMotionCompletedAt?: string | null;
  /** Retained exact-frame observation evidence keyed by frameId for the active goal. */
  observedFramesById?: Record<string, RetainedObservationEvidence>;
  /** Frame ID observed on an earlier step and awaiting outward spoken commentary. */
  pendingVisualReferentFrameId?: string | null;
  /** Track IDs already visually inspected during this embodied tool loop. */
  inspectedTrackIds?: string[];
  priorStepWasSoloConversationSpeech?: boolean;
  lastConversationUtteranceId?: string;
}

export interface EmbodiedToolDispatchState extends EmbodiedToolLoopState {
  pendingItems: PendingToolDispatchItem[];
  terminal: EmbodiedTerminalObjective | null;
  escalateToLoop: boolean;
  oneShotMode: boolean;
  oneShotTaskDecision?: EnvironmentTaskDecision | null;
  oneShotActionSummary?: Record<string, unknown> | null;
  timings?: ProviderTimings | null;
  lastToolCalls?: ProviderToolCall[];
  /** Newly spoken outward conversation text emitted on this loop step (`speak_aloud` / `speak_final`). */
  stepSpeechText?: string;
  /** Deterministic idempotency key shared between live `conversation_feed` and `deliver-reply` on this step. */
  stepDeliveryKey?: string;
}

export function describePendingToolActivity(
  items: readonly PendingToolDispatchItem[],
  stepCount: number,
): string {
  const parts: string[] = [];
  for (const item of items) {
    if (item.kind === 'terminal') continue;
    if (item.kind === 'capture_photo' || item.kind === 'visual_read') {
      const pointLabels = Array.isArray(item.args.points)
        ? item.args.points
            .map((p): string => (isRecord(p) && typeof p.label === 'string' ? p.label.trim() : ''))
            .filter(Boolean)
        : [];
      if (item.kind === 'capture_photo') {
        parts.push('Capturing camera photo');
      } else if (item.args.inspect_frame === true && pointLabels.length > 0) {
        parts.push(`Inspecting camera frame & ranging ${pointLabels.join(', ')}`);
      } else if (item.args.inspect_frame === true) {
        parts.push('Inspecting live camera frame');
      } else if (pointLabels.length > 0) {
        parts.push(`Projecting 2D points (${pointLabels.join(', ')})`);
      } else if (item.args.depth === true) {
        parts.push('Checking depth clearance');
      } else if (item.args.curiosity_sectors === true) {
        parts.push('Reading spatial curiosity');
      } else {
        parts.push('Sensing environment');
      }
      continue;
    }
    if (item.toolName === 'move_body') {
      const mode = typeof item.args.mode === 'string' ? item.args.mode : '';
      if (mode === 'relative_turn' && (typeof item.args.degrees === 'number' || item.args.direction === 'left' || item.args.direction === 'right')) {
        const rawDeg = typeof item.args.degrees === 'number' && Number.isFinite(item.args.degrees) && item.args.degrees !== 0 ? item.args.degrees : 90;
        const effectiveDeg = item.args.direction === 'right' ? -Math.abs(rawDeg) : item.args.direction === 'left' ? Math.abs(rawDeg) : rawDeg;
        const deg = Math.round(effectiveDeg);
        parts.push(`Turning ${deg >= 0 ? 'left' : 'right'} ${Math.abs(deg)}° to scan`);
      } else if (mode === 'approach' && typeof item.args.target_label_or_id === 'string' && item.args.target_label_or_id.trim()) {
        parts.push(`Approaching ${item.args.target_label_or_id.trim()}`);
      } else if (mode === 'approach' && Array.isArray(item.args.target_point) && item.args.target_point.length === 2) {
        parts.push(`Approaching [${Math.round(Number(item.args.target_point[0]))}, ${Math.round(Number(item.args.target_point[1]))}]`);
      } else if (mode === 'walk') {
        const dir = typeof item.args.direction === 'string' && item.args.direction.trim()
          ? item.args.direction.trim()
          : 'forward';
        parts.push(`Walking ${dir}`);
      } else if (mode === 'stop') {
        parts.push('Stopping movement');
      } else {
        parts.push('Moving robot');
      }
      continue;
    }
    if (item.toolName === 'control_posture_or_expression') {
      const kind = typeof item.args.kind === 'string' ? item.args.kind : '';
      const extracted = extractToolMotionIntent(item.args);
      const freeForm = extracted.freeFormDescription
        || (typeof item.args.description === 'string' ? item.args.description.trim() : '');
      if (kind === 'face_expression' && typeof item.args.expression === 'string' && item.args.expression.trim()) {
        parts.push(`Setting expression (${item.args.expression.trim()})`);
      } else if (freeForm) {
        parts.push(`Performing ${freeForm}`);
      } else if (extracted.dsl) {
        parts.push(`Performing ${describeMotionDsl(extracted.dsl)}`);
      } else if (extracted.intent) {
        parts.push(`Performing ${describeMotionIntent(extracted.intent)}`);
      } else {
        parts.push('Adjusting posture');
      }
      continue;
    }
    if (item.kind === 'memory_search') {
      parts.push('Searching memories');
      continue;
    }
    if (item.kind === 'big_brother_tool') {
      parts.push('Delegating computer task');
      continue;
    }
    if (item.kind === 'background_agent') {
      const agentId = typeof item.args.agent_id === 'string' && item.args.agent_id.trim()
        ? item.args.agent_id.trim()
        : 'background';
      parts.push(`Running ${agentId} agent`);
      continue;
    }
  }
  if (parts.length === 0) {
    if (items.some(i => i.kind === 'speak_aloud')) {
      return `Speaking aloud (step ${stepCount})…`;
    }
    return `Executing step ${stepCount}…`;
  }
  return `${parts.join(' · ')}…`;
}

export {
  summarizeEmbodiedTurnAttribution,
  type EmbodiedTurnAttribution,
  type EmbodiedTurnToolSummary,
} from './types.js';
