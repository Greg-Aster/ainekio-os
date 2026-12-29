import type { EnvironmentVisualFrame } from '../types/environment.js';
import type { EnvironmentMotionIntent } from './posture-intent.js';

export type { EnvironmentVisualFrame, EnvironmentMotionIntent };

export type EnvironmentActionType =
  | 'move'
  | 'look'
  | 'jump'
  | 'interact'
  | 'stop'
  | 'captureImage'
  | 'requestMotion'
  | 'faceExpression'
  | 'speak'
  | 'sendText';

/**
 * Spatial reference used by an admitted motion objective. These values describe
 * what the adapter can control, not merely which joint or named commands it can
 * execute.
 */
export const ENVIRONMENT_MOTION_CLASSES = [
  'body_local',
  'open_loop_displacement',
  'target_relative',
] as const;

export type EnvironmentMotionClass = typeof ENVIRONMENT_MOTION_CLASSES[number];

/**
 * Monotonic action/camera handoff timestamps contributed by their owning
 * process. Missing stages stay absent rather than being inferred by another
 * owner.
 */
export interface EnvironmentActionTiming {
  version: 1;
  queueEnteredAt?: string;
  leaseGrantedAt?: string;
  bridgeActionSentAt?: string;
  adapterActionReceivedAt?: string;
  captureStartedAt?: string;
  frameReadyAt?: string;
  adapterFeedbackSentAt?: string;
  bridgeFeedbackReceivedAt?: string;
  coreFeedbackReceivedAt?: string;
  bridgeFrameReceivedAt?: string;
  coreObservationReceivedAt?: string;
}

export interface EnvironmentActionStageDurations {
  queueToLeaseMs?: number;
  leaseToBridgeMs?: number;
  bridgeToAdapterMs?: number;
  adapterToCaptureMs?: number;
  captureToFrameMs?: number;
  frameToBridgeMs?: number;
  adapterFeedbackToBridgeMs?: number;
  bridgeToCoreFeedbackMs?: number;
  bridgeFrameToCoreObservationMs?: number;
}

export interface EnvironmentNormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EnvironmentCapabilities {
  locomotion?: { commands: string[]; goalKinds: EnvironmentLocomotionGoal['kind'][]; lateral?: boolean };
  actions: EnvironmentActionType[];
  /** Display assets advertised by the selected body's existing expression library. */
  expressionLibrary?: Array<{ name: string; label: string; group?: string }>;
  expressionFeedback?: boolean;
  /** Motion references the adapter can truthfully execute. */
  motionClasses?: EnvironmentMotionClass[];
  text?: boolean;
  movement?: boolean;
  visual?: boolean;
  map?: boolean;
  /** True only when the adapter provides target-aware path planning and obstacle handling. */
  navigation?: boolean;
}

export interface EnvironmentTextEvent {
  id: string;
  source: 'player' | 'npc' | 'system' | 'environment';
  text: string;
  timestamp: string;
  senderId?: string;
  senderName?: string;
  channel?: string;
  metadata?: Record<string, unknown>;
}

/** Outbound workflow message streamed through Environment Bridge to Body Control. */
export interface EnvironmentBridgeTextStreamItem {
  id: string;
  sessionId: string;
  text: string;
  role: 'assistant' | 'user' | 'system';
  source?: string;
  cognitiveMode?: string;
  executionId?: string;
  timestamp: string;
}

export interface EnvironmentCoordinate {
  x?: number;
  y?: number;
  z?: number;
  latitude?: number;
  longitude?: number;
  altitude?: number;
  heading?: number;
  level?: string;
  coordinateSystem?: string;
}

export interface EnvironmentLocationData {
  position?: EnvironmentCoordinate;
  heading?: number;
  areaId?: string;
  roomId?: string;
  label?: string;
  description?: string;
  data?: Record<string, unknown>;
}

export interface EnvironmentMapLandmark {
  id?: string;
  label?: string;
  type?: string;
  position?: EnvironmentCoordinate;
  description?: string;
  data?: Record<string, unknown>;
}

export interface EnvironmentMapRegion {
  id?: string;
  label?: string;
  type?: string;
  bounds?: Record<string, unknown>;
  description?: string;
  data?: Record<string, unknown>;
}

export interface EnvironmentMapPath {
  id?: string;
  label?: string;
  type?: string;
  from?: string;
  to?: string;
  points?: EnvironmentCoordinate[];
  description?: string;
  data?: Record<string, unknown>;
}

export interface EnvironmentMapData {
  id?: string;
  label?: string;
  timestamp?: string;
  coordinateSystem?: string;
  origin?: EnvironmentCoordinate | Record<string, unknown>;
  bounds?: Record<string, unknown>;
  landmarks?: EnvironmentMapLandmark[];
  regions?: EnvironmentMapRegion[];
  paths?: EnvironmentMapPath[];
  notes?: string | string[];
  data?: Record<string, unknown>;
}

export interface EnvironmentFeedback {
  id: string;
  timestamp: string;
  type: 'accepted' | 'rejected' | 'completed' | 'cancelled' | 'expired' | 'failed' | 'status' | 'outcome_unknown';
  message: string;
  actionId?: string;
  data?: Record<string, unknown>;
}

/** Termination evidence is independent of whether the physical outcome is known. */
export function environmentActionHasEnded(feedback: Pick<EnvironmentFeedback, 'type' | 'data'>): boolean {
  return ['completed', 'cancelled', 'failed', 'rejected', 'expired'].includes(feedback.type)
    || feedback.type === 'outcome_unknown' && feedback.data?.executionEnded === true;
}

export interface SpatialCuriositySector {
  sector: number;
  centerDeg: number;
  lastSeenSecAgo: number | null;
  freeFloorMeters: number | null;
  objects: string[];
}

export interface SpatialTrackedObject {
  trackId: string;
  label: string;
  sector: number;
  inspected: boolean;
  lastSeenSecAgo: number;
}

export interface SpatialCuriosityState {
  headingDeg: number | null;
  currentSector: number | null;
  secondsStationary: number;
  secondsSinceHumanActivity: number | null;
  sectors: SpatialCuriositySector[];
  trackedObjects: SpatialTrackedObject[];
}

export interface EnvironmentObservation {
  /** Stable adapter receipt identity for replay and acknowledgement. */
  id?: string;
  environmentId: string;
  adapter: string;
  sessionId: string;
  timestamp: string;
  capabilities: EnvironmentCapabilities;
  text?: EnvironmentTextEvent[];
  state?: Record<string, unknown> & {
    spatialCuriosity?: SpatialCuriosityState;
  };
  location?: EnvironmentLocationData;
  map?: EnvironmentMapData;
  visual?: EnvironmentVisualFrame;
  visuals?: EnvironmentVisualFrame[];
  feedback?: EnvironmentFeedback[];
  metadata?: Record<string, unknown>;
}

export interface EnvironmentLocomotionEvidence {
  available: boolean;
  reason?: string;
  source: string;
  robotId: string;
  referenceId: string;
  observedAt: string;
  expiresAt?: string;
}
export interface EnvironmentLocomotionMeasurement {
  camera?: EnvironmentLocomotionEvidence & { frameId?: string };
  position?: EnvironmentLocomotionEvidence & { xMetres: number; yMetres: number; headingDegrees: number; uncertaintyMetres: number | null };
  yaw?: EnvironmentLocomotionEvidence & { degrees: number; uncertaintyDegrees: number | null };
  target?: EnvironmentLocomotionEvidence & { frameId: string; referenceFrameId?: string; trackId?: string; queryId?: string; groundContact?: { x: number; y: number }; referencePoint?: { x: number; y: number }; rangeMetres?: number; boxHeight?: number; horizontalOffset?: number; uncertaintyMetres: number | null };
}
export interface EnvironmentLocomotionTarget {
  frameId: string;
  frameTimestamp: string;
  box: EnvironmentNormalizedBox;
  trackId?: string;
  queryId?: string;
  groundContact?: { x: number; y: number };
}
export type EnvironmentLocomotionProximity =
  | { kind: 'metric'; metres: number; tolerance: number }
  | { kind: 'imageRelative'; boxHeight: number; tolerance: number };
export type EnvironmentLocomotionGoal =
  | { kind: 'distance'; direction: 'forward' | 'back' | 'left' | 'right'; metres: number; tolerance: number }
  | { kind: 'relativeTurn'; degrees: number; tolerance: number }
  | { kind: 'approach'; target: EnvironmentLocomotionTarget; proximity: EnvironmentLocomotionProximity }
  | { kind: 'follow'; target: EnvironmentLocomotionTarget; proximity: EnvironmentLocomotionProximity; endingCondition: string }
  | { kind: 'visual'; target: string; completionCriteria: string };

export interface ActionCoarticulationEnvelope {
  utteranceId: string;
  executionId?: string;
  beatIndex: number;
  afterUtteranceId?: string;
  syncOn: 'speech_onset' | 'immediate';
  armTimeoutMs: number;
  sustainFaceUntilSpeechEnd: boolean;
  hasExplicitFace?: boolean;
}

export interface EnvironmentSpeechActionMetadata extends Record<string, unknown> {
  owner?: 'tts-out';
  speechFormat?: 'pcm_s16le' | 'kiolec_v2';
  speechKiolecBase64?: string;
  speechRequestId?: string;
  speechChunkIndex?: number;
  speechChunkCount?: number;
  speechUtteranceId?: string;
  speechExecutionId?: string;
  speechBeatIndex?: number;
  speechMode?: 'conversation' | 'inner';
  speechText?: string;
}

export interface EnvironmentAction {
  locomotionGoal?: EnvironmentLocomotionGoal;
  id: string;
  sessionId?: string;
  type: EnvironmentActionType;
  createdAt: string;
  /** When type === 'stop' and detach === true, Body Control disarms servo PWM without invoking Freestyle. */
  detach?: boolean;
  text?: string;
  vector?: { x?: number; y?: number; z?: number };
  direction?: 'forward' | 'back' | 'left' | 'right';
  continuous?: boolean;
  speed?: number;
  stride?: number;
  rate?: number;
  gait?: 'walk' | 'crawl' | 'run' | 'crab';
  forward?: number;
  turn?: number;
  lateral?: number;
  /** Internal update of the admitted motion, never a new model-selected action. */
  movementUpdate?: { actionId: string; revision: number; controls: Record<string, number> };

  description?: string;
  dsl?: string;
  intent?: EnvironmentMotionIntent;
  expression?: string;
  displayToken?: string;
  displayIfToken?: string;
  displayTimeoutMs?: number;
  displayBackground?: boolean;
  displayRelease?: boolean;
  units?: number;
  amount?: number;
  durationMs?: number;
  target?: string;
  speechArtifactId?: string;
  speechDurationMs?: number;
  coarticulation?: ActionCoarticulationEnvelope;
  timing?: EnvironmentActionTiming;
  metadata?: Record<string, unknown>;
}

export interface EnvironmentCommandWork extends EnvironmentAction {
  bodyLease?: import('../queue/types.js').BodyLease;
  workItemId?: string;
  executionId?: string;
  effectId?: string;
  status: 'pending' | 'dispatched' | 'accepted' | 'cancelled' | 'expired' | 'failed' | 'rejected';
  dispatchedAt?: string;
  completedAt?: string;
  result?: EnvironmentFeedback;
  correlationId?: string;
}

export interface EnvironmentActionQueueOptions {
  allowedActions?: EnvironmentActionType[];
  maxDurationMs?: number;
  defaultDurationMs?: number;
  sessionId?: string;
  username?: string;
  source?: 'user' | 'system' | 'timer' | 'autonomy' | 'environment';
  correlationId?: string;
  idempotencyKey?: string;
  originatingInstruction?: string;
}

/** Trusted Work Coordinator context for one Environment action. */
export interface EnvironmentActionContext {
  actionId: string;
  status: string;
  requested: {
    type?: EnvironmentActionType;
    description?: string;
    direction?: EnvironmentAction['direction'];
    units?: number;
    target?: string;
  };
  correlationId?: string;
  originatingInstruction?: string;
  queuedAt: string;
  completedAt?: string;
  result?: {
    type?: string;
    message?: string;
  };
  robotObserver?: Record<string, unknown>;
  actionTiming?: EnvironmentActionTiming;
}

export interface EnvironmentSessionState {
  sessionId: string;
  environmentId: string;
  adapter: string;
  status: 'connected' | 'stale' | 'disconnected';
  firstSeenAt: string;
  lastSeenAt: string;
  latestObservation?: EnvironmentObservation;
  /** Last reported event identity, retained independently of the current observation. */
  latestBodyEvent?: {
    identity: string;
    observedAt: string;
    robotId?: string;
    epoch?: string | number;
    gatewayInstance?: string;
  };
  /** Recorded connection transitions, independent of ordinary heartbeat updates. */
  connectionRevision?: number;
  /** Latest received camera evidence; retains its capture time across text/status updates. */
  latestVisual?: EnvironmentVisualFrame;
  /** Outbound workflow text outputs queued for live delivery to Body Control. */
  pendingTextStream?: EnvironmentBridgeTextStreamItem[];
  deliveredTextStreamIds?: string[];
  /** Active bridge resource registrations; execution remains the lifetime owner. */
  depthDemands?: Record<string, { executionId: string; username: string; readOwner: string; requestId: string }>;
}

export interface EnvironmentBridgeState {
  enabled: boolean;
  updatedAt: string;
  sessions: Record<string, EnvironmentSessionState>;
  feedback: EnvironmentFeedback[];
}

export interface EnvironmentBridgeSummary {
  enabled: boolean;
  updatedAt: string;
  sessionCount: number;
  pendingCommandCount: number;
  sessions: Array<EnvironmentSessionState & { pendingCommandCount: number }>;
}

export interface EmbodiedTurnToolSummary {
  tool: string;
  mode?: string;
  action?: string;
  status: string;
}

export interface EmbodiedTurnAttribution {
  origin: 'human' | 'body_event' | 'autonomy';
  objectiveStatus: 'completed' | 'parked' | 'failed' | 'await_user' | 'cancelled' | 'in_progress';
  stepCount: number;
  toolsExecuted: EmbodiedTurnToolSummary[];
  hadPhysicalActionReceipt: boolean;
  hadVisualFrameReceipt: boolean;
}

function isPlainTurnRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseTurnToolCallArguments(raw: unknown): Record<string, unknown> {
  if (isPlainTurnRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainTurnRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseTurnToolReceiptDelta(content: unknown): Record<string, unknown> | null {
  const rawText = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (content.find((part: any) => part?.type === 'text') as { text?: string } | undefined)?.text ?? ''
      : '';
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  for (const candidate of [trimmed, trimmed.split('\n')[0] ?? '']) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (isPlainTurnRecord(parsed)) return parsed;
    } catch {
      // Fall through to first-line fallback when evicted frame note follows JSON.
    }
  }
  return null;
}

function summarizeTurnToolCall(
  tool: string,
  args: Record<string, unknown>,
  delta: Record<string, unknown> | null,
): { summary: EmbodiedTurnToolSummary; physicalReceipt: boolean; visualReceipt: boolean } {
  let mode: string | undefined;
  let action: string | undefined;
  if (tool === 'move_body') {
    if (typeof args.mode === 'string' && args.mode.trim()) mode = args.mode.trim();
    if (typeof args.direction === 'string' && args.direction.trim()) action = args.direction.trim();
    else if (typeof args.target_label_or_id === 'string' && args.target_label_or_id.trim()) action = args.target_label_or_id.trim();
  } else if (tool === 'control_posture_or_expression') {
    if (typeof args.kind === 'string' && args.kind.trim()) mode = args.kind.trim();
    if (typeof args.preset === 'string' && args.preset.trim()) action = args.preset.trim();
    else if (typeof args.expression === 'string' && args.expression.trim()) action = args.expression.trim();
    else if (typeof args.description === 'string' && args.description.trim()) action = args.description.trim().slice(0, 80);
  } else if (tool === 'sense_environment') {
    if (args.capture_photo === true) mode = 'capture_photo';
    else if (args.inspect_frame === true) mode = 'inspect_frame';
    else if (Array.isArray(args.points) && args.points.length > 0) mode = 'points';
    else if (args.depth === true) mode = 'depth';
    else if (args.curiosity_sectors === true) mode = 'curiosity_sectors';
    else mode = 'snapshot';
  } else if (tool === 'speak_aloud') {
    mode = typeof args.mode === 'string' && args.mode.trim() ? args.mode.trim() : 'conversation';
  } else if (tool === 'delegate_operator') {
    if (typeof args.target === 'string' && args.target.trim()) mode = args.target.trim();
    if (typeof args.agent_id === 'string' && args.agent_id.trim()) action = args.agent_id.trim();
  } else if (tool === 'complete_or_park_objective') {
    if (typeof args.status === 'string' && args.status.trim()) mode = args.status.trim();
  }

  const status = typeof delta?.status === 'string' && delta.status.trim()
    ? delta.status.trim()
    : delta?.admitted === true ? 'admitted'
      : delta?.admitted === false ? 'rejected'
        : delta?.queued === true ? 'queued'
          : delta?.queued === false ? 'skipped'
            : 'ok';

  const physicalReceipt = (tool === 'move_body' || tool === 'control_posture_or_expression')
    && (status === 'completed' || status === 'ok' || status === 'admitted');
  const visualReceipt = tool === 'sense_environment'
    && delta?.visual_unavailable !== true
    && status !== 'camera_offline'
    && status !== 'invalid_arguments'
    && typeof delta?.frame_id === 'string'
    && delta.frame_id.trim().length > 0;

  return {
    summary: { tool, ...(mode ? { mode } : {}), ...(action ? { action } : {}), status },
    physicalReceipt,
    visualReceipt,
  };
}

export function summarizeEmbodiedTurnAttribution(params: {
  messages: ReadonlyArray<{
    role: string;
    content?: unknown;
    tool_call_id?: string;
    tool_calls?: ReadonlyArray<{ id?: string; function?: { name?: string; arguments?: unknown } }>;
  }>;
  origin: EmbodiedTurnAttribution['origin'];
  objectiveStatus: EmbodiedTurnAttribution['objectiveStatus'];
  stepCount: number;
  observedFramesById?: Record<string, unknown>;
}): EmbodiedTurnAttribution {
  let startIndex = 0;
  for (let idx = params.messages.length - 1; idx >= 0; idx -= 1) {
    if (params.messages[idx]?.role === 'user') {
      startIndex = idx + 1;
      break;
    }
  }
  const activeSlice = params.messages.slice(startIndex);
  const deltaByCallId = new Map<string, Record<string, unknown> | null>();
  for (const msg of activeSlice) {
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      deltaByCallId.set(msg.tool_call_id, parseTurnToolReceiptDelta(msg.content));
    }
  }
  const toolsExecuted: EmbodiedTurnToolSummary[] = [];
  let hadPhysicalActionReceipt = false;
  let hadVisualFrameReceipt = Boolean(params.observedFramesById && Object.keys(params.observedFramesById).length > 0);
  for (const msg of activeSlice) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      const toolName = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!toolName) continue;
      const args = parseTurnToolCallArguments(tc.function?.arguments);
      const delta = typeof tc.id === 'string' && deltaByCallId.has(tc.id) ? (deltaByCallId.get(tc.id) ?? null) : null;
      const entry = summarizeTurnToolCall(toolName, args, delta);
      toolsExecuted.push(entry.summary);
      if (entry.physicalReceipt) hadPhysicalActionReceipt = true;
      if (entry.visualReceipt) hadVisualFrameReceipt = true;
    }
  }
  return {
    origin: params.origin,
    objectiveStatus: params.objectiveStatus,
    stepCount: params.stepCount,
    toolsExecuted,
    hadPhysicalActionReceipt,
    hadVisualFrameReceipt,
  };
}
