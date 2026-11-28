import { projectRobotStatusContext } from '../robot-status.js'
import { normalizeLocomotionGoal } from './active-task.js'
import { normalizeEnvironmentTargetBox } from './visual-approach.js'
import { recognitionImageAssociation, projectEnvironmentVisualFrame } from './perception.js'
import type { EnvironmentTaskProgram, EnvironmentTaskStep } from './active-task.js'
import {
  ENVIRONMENT_MOTION_CLASSES,
  normalizeEnvironmentVisualInspectionTarget,
  normalizeEnvironmentVisualTarget,
  type EnvironmentAction,
  type EnvironmentActionType,
  type EnvironmentCapabilities,
  type EnvironmentMotionClass,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from './index.js';

// Joint trajectories are owned by Body Control, not the task selector.
const DIRECT_ACTION_TYPES = new Set<EnvironmentActionType>([
  'move',
  'look',
  'jump',
  'interact',
  'stop',
  'captureImage',
  'requestMotion',
  'faceExpression',
  'inspect',
  'visualApproach',
  'sendText',
]);
export const ENVIRONMENT_TASK_OUTCOMES = [
  'complete',
  'observe',
  'act',
  'report',
  'curiosity',
  'background',
  'request_user',
  'wait',
] as const;

type EnvironmentTaskOutcome = typeof ENVIRONMENT_TASK_OUTCOMES[number];

export const ENVIRONMENT_COMPLETION_BASES = [
  'none',
  'action_result',
  'visual_observation',
  'environment_state',
  'user_input',
] as const;

type EnvironmentCompletionBasis = typeof ENVIRONMENT_COMPLETION_BASES[number];

const ENVIRONMENT_CONTINUATION_POLICIES = ['none', 'bounded'] as const;

type EnvironmentContinuationPolicy = typeof ENVIRONMENT_CONTINUATION_POLICIES[number];

const ENVIRONMENT_ACTION_PURPOSES = [
  'expression',
  'information_gain',
  'task_effect',
] as const;

export type EnvironmentActionPurpose = typeof ENVIRONMENT_ACTION_PURPOSES[number];

type EnvironmentVisualEvidenceMode = 'single' | 'comparison';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizedEnvironmentActionPurpose(value: unknown): EnvironmentActionPurpose | null {
  return typeof value === 'string'
    && ENVIRONMENT_ACTION_PURPOSES.includes(value as EnvironmentActionPurpose)
    ? value as EnvironmentActionPurpose
    : null;
}

export function normalizedEnvironmentMotionClass(value: unknown): EnvironmentMotionClass | null {
  return typeof value === 'string'
    && ENVIRONMENT_MOTION_CLASSES.includes(value as EnvironmentMotionClass)
    ? value as EnvironmentMotionClass
    : null;
}

export interface EnvironmentTaskDecision {
  outcome: EnvironmentTaskOutcome;
  reason: string;
  /** Model-authored durable objective. A decision without an objective is not a task. */
  objective: string;
  completionCriteria?: string;
  objectiveComplete: boolean;
  continuationPolicy?: EnvironmentContinuationPolicy;
  requiredCompletionBasis?: EnvironmentCompletionBasis;
  /** Environment LLM-owned semantic motion reference for the selected action. */
  motionClass?: EnvironmentMotionClass;
  /** Optional semantic hint used to align the evidence contract when present. */
  actionPurpose?: EnvironmentActionPurpose;
  /** Short current-scene description used only for asynchronous familiarity search. */
  observationSummary?: string;
  /** Whether visual proof needs one current frame or a before/after comparison. */
  visualEvidenceMode?: EnvironmentVisualEvidenceMode;
  /** Model-authored evidence for a completion claim. Visual evidence must cite the current frame id. */
  completionEvidence?: string;
}

const SELECTOR_MAX_OBJECT_KEYS = 12;
const SELECTOR_MAX_ARRAY_ITEMS = 8;
const SELECTOR_MAX_DEPTH = 3;

function projectSelectorEvidence(
  value: unknown,
  budget: { remaining: number },
  depth = 0,
  maxDepth = SELECTOR_MAX_DEPTH,
): unknown {
  if (budget.remaining <= 0) return undefined;
  if (typeof value === 'string') {
    budget.remaining -= 1;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    budget.remaining -= 1;
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, SELECTOR_MAX_ARRAY_ITEMS).flatMap(item => {
      const projected = projectSelectorEvidence(item, budget, depth + 1, maxDepth);
      return projected === undefined ? [] : [projected];
    });
  }
  if (!isRecord(value) || depth >= maxDepth) return undefined;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, SELECTOR_MAX_OBJECT_KEYS)
      .flatMap(([key, nested]) => {
        const projected = projectSelectorEvidence(nested, budget, depth + 1, maxDepth);
        return projected === undefined ? [] : [[key, projected]];
      }),
  );
}

export function projectSpatialAffordances(spatialCuriosity: unknown): Record<string, unknown> | undefined {
  if (!isRecord(spatialCuriosity)) return undefined;
  const uninspectedObjects = Array.isArray(spatialCuriosity.trackedObjects)
    ? spatialCuriosity.trackedObjects
        .filter((obj): obj is Record<string, unknown> => isRecord(obj) && obj.inspected !== true)
        .slice(0, 8)
        .map(obj => ({
          label: obj.label,
          sector: obj.sector ?? null,
          trackId: obj.trackId ?? null,
          ...(typeof obj.bearingDeg === 'number' ? { bearingDeg: obj.bearingDeg } : {}),
          ...(typeof obj.relativeBearingDeg === 'number' ? { relativeBearingDeg: obj.relativeBearingDeg } : {}),
          ...(typeof obj.rangeMeters === 'number' ? { rangeMeters: obj.rangeMeters } : {}),
          ...(typeof obj.lastSeenSecAgo === 'number' ? { lastSeenSecAgo: obj.lastSeenSecAgo } : {}),
        }))
    : [];
  const sectors = Array.isArray(spatialCuriosity.sectors)
    ? spatialCuriosity.sectors
        .filter((sec): sec is Record<string, unknown> => isRecord(sec))
        .map(sec => ({
          sector: sec.sector ?? sec.name ?? null,
          ...(typeof sec.centerDeg === 'number' ? { centerDeg: sec.centerDeg } : {}),
          observed: sec.lastSeenSecAgo !== null && sec.lastSeenSecAgo !== undefined ? true : Boolean(sec.observed),
          ...(typeof sec.freeFloorMeters === 'number' ? { freeFloorMeters: sec.freeFloorMeters } : {}),
          ...(typeof sec.lastSeenSecAgo === 'number' ? { lastSeenSecAgo: sec.lastSeenSecAgo } : {}),
          ...(Array.isArray(sec.objects) && sec.objects.length > 0 ? { objects: sec.objects.slice(0, 4) } : {}),
        }))
    : [];
  const affordances = Array.isArray(spatialCuriosity.affordances)
    ? spatialCuriosity.affordances.filter(isRecord).slice(0, 8)
    : [];
  const blockedSectors = Array.isArray(spatialCuriosity.blockedSectors)
    ? spatialCuriosity.blockedSectors.filter(isRecord)
    : sectors.filter(sec => typeof sec.freeFloorMeters === 'number' && sec.freeFloorMeters < 0.35);
  const openSectors = Array.isArray(spatialCuriosity.openSectors)
    ? spatialCuriosity.openSectors.filter(isRecord)
    : sectors.filter(sec => sec.freeFloorMeters === undefined || sec.freeFloorMeters >= 0.45);
  if (!uninspectedObjects.length && !sectors.length && !affordances.length) return undefined;
  return {
    ...(typeof spatialCuriosity.headingDeg === 'number' ? { headingDeg: spatialCuriosity.headingDeg } : {}),
    ...(typeof spatialCuriosity.currentSector === 'number' ? { currentSector: spatialCuriosity.currentSector } : {}),
    ...(typeof spatialCuriosity.secondsStationary === 'number' ? { secondsStationary: spatialCuriosity.secondsStationary } : {}),
    ...(affordances.length ? { affordances } : {}),
    uninspectedObjects,
    ...(blockedSectors.length ? { blockedSectors } : {}),
    ...(openSectors.length ? { openSectors } : {}),
    sectors,
  };
}

export function projectSelectorState(value: unknown): unknown {
  if (!isRecord(value)) return value;
  // Gateway transport diagnostics stay in the observation store. Model context
  // describes the selected body, preserving its reported state without a token
  // or field-count cutoff. Other environment state remains intact.
  // Recognition has one read-time projection below the environment envelope.
  // A saved raw perception here would contradict that projection after telemetry.
  const { perception: _perception, spatialCuriosity: _spatialCuriosity, ...state } = value;
  const body = isRecord(value.body) ? value.body : null;
  const gateway = isRecord(value.gateway) ? value.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selected = typeof body?.robotId === 'string' ? robots?.[body.robotId] : null;
  const robot = isRecord(selected) ? selected : null;
  const measurement = isRecord(state.locomotionMeasurement) ? state.locomotionMeasurement : null;
  const position = isRecord(measurement?.position) ? measurement.position : null;
  // A dashboard preview is image content, not a textual position measurement.
  // Project old stored observations as well without mutating their source evidence.
  const { depthPreview: _depthPreview, ...positionEvidence } = position ?? {};
  return {
    ...state,
    ...(measurement && position ? { locomotionMeasurement: { ...measurement, position: positionEvidence } } : {}),
    ...(gateway && robots ? {
      gateway: { selectedRobot: robot ? {
        robotId: body!.robotId,
        ...(robot.epoch !== undefined ? { epoch: robot.epoch } : {}),
        model: robot.model,
        profile: robot.profile,
        mode: robot.mode,
        connectionState: robot.connection_state,
        activeWalk: robot.active_walk,
        posture: robot.posture ?? null,
        lastTerminal: robot.last_terminal,
        ...(isRecord(robot.status) ? { status: robot.status } : {}),
        motorOutput: isRecord(robot.status) ? {
          output_ready: robot.status.output_ready ?? null,
          servoPwmOutputEnabled: robot.status.output_armed ?? null,
          output_fault: robot.status.output_fault ?? null,
          timestamp: robot.status.status_received_at ?? null,
        } : null,
      } : null },
    } : {}),
    ...(isRecord(value.activeMovementUpdates) ? {
      activeMovementUpdates: { version: value.activeMovementUpdates.version,
        available: value.activeMovementUpdates.available, controls: value.activeMovementUpdates.controls },
    } : {}),
  };
}

/** History remains evidence, not additional system instructions. Preserve the
 * canonical buffer's dates and source identities through model presentation. */
export function projectEnvironmentHistory(value: unknown) {
  const entries = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.messages) ? value.messages : [];
  const conversation: Array<{ role: string; content: string; timestamp?: string | number }> = [];
  const innerDialogue: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.content !== 'string' || !entry.content.trim()) continue;
    const timestamp = typeof entry.timestamp === 'number' ? new Date(entry.timestamp).toISOString()
      : typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
    const meta = isRecord(entry.meta) ? entry.meta : {};
    if (meta.isInnerDialogue === true) {
      innerDialogue.push({ type: meta.originalRole, timestamp, source: meta.dialogueSource,
        content: entry.content.trim() });
    } else if (entry.role === 'user' || entry.role === 'assistant') {
      conversation.push({ role: entry.role, content: entry.content.trim(), ...(timestamp ? { timestamp } : {}) });
    }
  }
  return { conversation, innerDialogue };
}

export interface EnvironmentSelectorEnvelopeInput {
  /** Frames selected alongside the attached images, in the same order. */
  visualFrames?: EnvironmentVisualFrame[];
  observationHistory?: import('../visual-observation.js').VisualObservationRecord[];
  execution?: unknown;
  activeExecutions?: EnvironmentExecutionTarget[];
  instruction: string;
  observation?: EnvironmentObservation | null;
  recentConversation?: Array<{ role: string; content: string; timestamp?: string | number }>;
  innerDialogue?: Array<Record<string, unknown>>;
  memories?: Array<string | Record<string, unknown>>;
  currentTime?: string;
  personaText?: string;
  robotStatus?: unknown;
  recognition?: unknown;
  replyToContent?: string;
  inputSource?: 'user' | 'autonomy';
  routing?: Record<string, boolean>;
  currentObservation?: boolean;
  currentVisionAvailable?: boolean;
}

export interface EnvironmentSelectorSystemInput {
  systemPrompt: string;
}

export function buildEnvironmentSelectorSystemPrompt(
  input: EnvironmentSelectorSystemInput,
): string {
  return input.systemPrompt.trim();
}

const VISION_OPERATION_DESCRIPTIONS = {
  acquire: 'Locate the requested target in a robot image and return candidates with their source frame and visible evidence. Candidate acquisition does not establish current tracking or task completion.',
  search: 'Configure the detector to search camera frames for the supplied object descriptions. Matching a category does not identify a particular physical object.',
  select: 'Use the selected region of the supplied source frame as a visual reference for the tracker. The frame ID refers to image evidence retained by this execution; box coordinates refer to that image.',
  release: 'Release the current visual target. This changes perception configuration, not robot movement.',
} as const;

const VISION_REFERENCE_FRAME_DESCRIPTION = 'Optional ID of a previously retained image to use as a comparison reference. Omit this field when locating the target in a fresh robot image. Supply the exact retained ID when using a reference image; there is no latest or default alias.';

const TASK_OUTPUT_DESCRIPTION = 'The task planner selects task state and executable actions. The conversation model receives the selected task results and generates the outward response when Intent selects needsResponse.';

function selectorCapabilityRules(capabilities: EnvironmentCapabilities, state: unknown): string[] {
  const actions = new Set(capabilities.actions);
  const recognition = isRecord(state) && isRecord(state.recognition) ? state.recognition : null;
  const visionOperations = new Set(Array.isArray(recognition?.visionOperations) ? recognition.visionOperations : []);
  return [
    TASK_OUTPUT_DESCRIPTION,
    actions.has('captureImage') ? `referenceFrameId: ${VISION_REFERENCE_FRAME_DESCRIPTION}` : '',
    ...Object.entries(VISION_OPERATION_DESCRIPTIONS)
      .filter(([operation]) => operation === 'acquire' ? actions.has('captureImage') : visionOperations.has(operation))
      .map(([operation, description]) => `${operation}: ${description}`),
    actions.has('faceExpression')
      ? 'faceExpression changes only the display to an expression from expressionLibrary; expression is the library identifier. It does not move the body.'
      : '',
    actions.has('requestMotion')
      ? 'requestMotion sends a movement description to the selected robot’s configured Body Control motion system. description states the requested movement; Body Control returns execution results.'
      : '',
    actions.has('move')
      ? 'Locomotion is selected with a locomotionGoal and gait controls. Select a distance, relativeTurn, approach, follow, or visual goal with its endpoint or continuation condition. Speed is a gait percentage, not measured velocity. Distance and angle progress use recorded estimates in metres and degrees with their source and uncertainty. Image-relative proximity is not metric distance. Bare gait starts are not available. Command acceptance, elapsed time, and gait-cycle counts do not establish arrival. The returned result distinguishes goal evidence from gait termination.'
      : '',
    actions.has('captureImage')
      ? 'captureImage: request one fresh frame when current visual evidence is absent.'
      : '',
    actions.has('inspect')
      ? 'inspect: use only for an advertised active-view target from the current frame.'
      : '',
    actions.has('visualApproach')
      ? 'visualApproach: use only for an advertised target_relative route bound to the current frame.'
      : '',
    actions.has('sendText')
      ? 'sendText: use only for text sent through the environment adapter.'
      : '',
  ].filter(Boolean);
}

/**
 * Bounded, user-agnostic selector input shared by runtime and system training.
 * Raw image bytes remain separate model content parts; only correlation and
 * freshness metadata are serialized here.
 */
export function buildEnvironmentSelectorEnvelope(
  input: EnvironmentSelectorEnvelopeInput,
): string {
  const now = new Date(input.currentTime ?? Date.now());
  const observation = input.observation;
  const frames = (input.visualFrames ?? []).map(projectEnvironmentVisualFrame);
  const recognition = isRecord(input.recognition) ? input.recognition : null;
  const sourceFrame = isRecord(recognition?.sourceFrame) ? recognition.sourceFrame : null;
  const association = recognitionImageAssociation(sourceFrame, input.visualFrames ?? []);
  const feedback = (observation?.feedback ?? []).slice(-3).map(event => ({
    type: event.type,
    actionId: event.actionId,
    message: event.message,
    command: isRecord(event.data) && typeof event.data.command === 'string'
      ? event.data.command
      : undefined,
  }));
  const state = observation ? projectSelectorState(observation.state ?? {}) : null;
  const location = projectSelectorEvidence(observation?.location, { remaining: 6 });
  const map = projectSelectorEvidence(observation?.map, { remaining: 6 });
  return JSON.stringify({
    currentTime: input.currentTime ?? now.toISOString(),
    localTime: now.toString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    currentInstruction: input.instruction,
    inputSource: input.inputSource ?? 'user',
    selectedRoutes: input.routing ?? {},
    evidenceAvailability: {
      environmentObservation: observation
        ? input.currentObservation === true ? 'triggering' : 'saved'
        : 'none',
      currentVision: input.currentVisionAvailable === true,
    },
    currentEnvironment: observation ? {
      sessionId: observation.sessionId,
      timestamp: observation.timestamp,
      state,
      ...(location !== undefined ? { location } : {}),
      ...(map !== undefined ? { map } : {}),
      capabilities: {
        actions: observation.capabilities.actions.slice(0, 32),
        ...(observation.capabilities.actions.includes('faceExpression')
          ? { expressionLibrary: observation.capabilities.expressionLibrary ?? [] } : {}),
        ...(observation.capabilities.locomotion ? { locomotion: { goalKinds: observation.capabilities.locomotion.goalKinds, lateral: observation.capabilities.locomotion.lateral } } : {}),
        motionClasses: observation.capabilities.motionClasses ?? [],
        navigation: observation.capabilities.navigation === true,
        visual: observation.capabilities.visual === true,
        movement: observation.capabilities.movement === true,
        activeView: Boolean(observation.capabilities.activeView),
        visualApproach: Boolean(observation.capabilities.visualApproach),
      },
      feedback,
      visualFrames: frames,
      ...(recognition ? { recognition: { ...recognition, ...association } } : {}),
      actionId: typeof observation.metadata?.actionId === 'string'
        ? observation.metadata.actionId
        : undefined,
      correlationId: typeof observation.metadata?.correlationId === 'string'
        ? observation.metadata.correlationId
        : undefined,
    } : null,
    capabilityRules: observation ? selectorCapabilityRules(observation.capabilities, state) : [],
    activePersona: input.personaText?.trim() || null,
    robotStatus: projectRobotStatusContext(input.robotStatus),
    execution: input.execution ?? null,
    ...(input.activeExecutions?.length ? { activeExecutions: input.activeExecutions } : {}),
    ...(input.observationHistory?.length ? { observationHistory: input.observationHistory } : {}),
    ...(input.replyToContent?.trim()
      ? { replyToContext: input.replyToContent.trim() }
      : {}),
    recentConversation: (input.recentConversation ?? []).map(message => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
    })),
    innerDialogue: input.innerDialogue ?? [],
    memories: input.memories ?? [],
  });
}

function normalizeAction(value: unknown, sessionId?: string): Partial<EnvironmentAction> | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== 'string' || !DIRECT_ACTION_TYPES.has(type as EnvironmentActionType)) {
    return null;
  }

  if (
    type === 'move'
    && typeof record.direction !== 'string'
    && (!record.vector || typeof record.vector !== 'object')
  ) {
    return null;
  }

  if (type === 'requestMotion' && (typeof record.description !== 'string' || !record.description.trim())) return null;
  if (record.detach !== undefined && (type !== 'stop' || typeof record.detach !== 'boolean')) return null;
  if (type === 'sendText' && (typeof record.text !== 'string' || !record.text.trim())) {
    return null;
  }
  if (type === 'faceExpression' && (typeof record.expression !== 'string' || !record.expression.trim())) return null;

  if (type === 'inspect' && (!record.inspectionTarget || typeof record.inspectionTarget !== 'object')) {
    return null;
  }
  if (type === 'visualApproach' && (!record.visualTarget || typeof record.visualTarget !== 'object')) {
    return null;
  }
  let inspectionTarget: EnvironmentAction['inspectionTarget'];
  if (type === 'inspect') {
    try {
      inspectionTarget = normalizeEnvironmentVisualInspectionTarget(record.inspectionTarget);
    } catch {
      return null;
    }
  }
  let visualTarget: EnvironmentAction['visualTarget'];
  if (type === 'visualApproach') {
    try {
      visualTarget = normalizeEnvironmentVisualTarget(record.visualTarget);
    } catch {
      return null;
    }
  }

  let locomotionGoal: EnvironmentAction['locomotionGoal'];
  try { if (record.locomotionGoal !== undefined) locomotionGoal = normalizeLocomotionGoal(record.locomotionGoal); } catch { return null; }
  if (type === 'move' && !locomotionGoal || type !== 'move' && locomotionGoal) return null;
  if (locomotionGoal && (record.continuous === false || record.durationMs !== undefined && record.durationMs !== 0 || record.units !== undefined || record.amount !== undefined)) return null;
  if (locomotionGoal?.kind === 'relativeTurn' && typeof record.direction === 'string') {
    const turnDir = record.direction.trim().toLowerCase().replace(/[-_\s]/g, '');
    if ((turnDir === 'right' || turnDir === 'turnright') && locomotionGoal.degrees > 0) return null;
    if ((turnDir === 'left' || turnDir === 'turnleft') && locomotionGoal.degrees < 0) return null;
  }
  if (type === 'move') {
    const gait = record.gait;
    if (gait !== undefined && (typeof gait !== 'string' || !['walk', 'crawl', 'run', 'crab'].includes(gait))) {
      return null;
    }
    const hasSpeed = record.speed !== undefined;
    const hasStride = record.stride !== undefined;
    const hasRate = record.rate !== undefined;
    if (hasSpeed && (hasStride || hasRate)) return null;
    if (hasStride !== hasRate) return null;
    const maxSpeed = gait === 'crawl' || gait === 'crab' ? 100 : 200;
    if (hasSpeed && (typeof record.speed !== 'number' || !Number.isFinite(record.speed) || record.speed < 0 || record.speed > maxSpeed)) {
      return null;
    }
    if (hasStride && (typeof record.stride !== 'number' || !Number.isFinite(record.stride) || record.stride < 1 || record.stride > 100)) {
      return null;
    }
    if (hasRate && (typeof record.rate !== 'number' || !Number.isFinite(record.rate) || record.rate < 0.25 || record.rate > 3)) {
      return null;
    }
    for (const axis of ['forward', 'turn', 'lateral'] as const) {
      const axisVal = record[axis];
      if (axisVal !== undefined && (typeof axisVal !== 'number' || !Number.isFinite(axisVal) || axisVal < -100 || axisVal > 100)) {
        return null;
      }
    }
    if (typeof record.direction === 'string') {
      const normDir = record.direction.trim().toLowerCase().replace(/[-_\s]/g, '');
      if (!['forward', 'ahead', 'up', 'back', 'backward', 'down', 'left', 'turnleft', 'right', 'turnright'].includes(normDir)) {
        return null;
      }
    }
  }
  const vector = record.vector && typeof record.vector === 'object'
    ? record.vector as EnvironmentAction['vector']
    : undefined;

  return {
    id: typeof record.id === 'string' ? record.id : undefined,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : sessionId,
    ...(type === 'faceExpression' ? { expression: (record.expression as string).trim() } : {}),
    ...(type === 'stop' && typeof record.detach === 'boolean' ? { detach: record.detach } : {}),
    type: type as EnvironmentActionType,
    locomotionGoal,
    ...(type === 'requestMotion' ? { description: (record.description as string).trim() } : {}),
    text: typeof record.text === 'string' ? record.text : undefined,
    direction: typeof record.direction === 'string' ? record.direction as EnvironmentAction['direction'] : undefined,
    units: typeof record.units === 'number' ? record.units : undefined,
    amount: typeof record.amount === 'number' ? record.amount : undefined,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : undefined,
    continuous: typeof record.continuous === 'boolean' ? record.continuous : undefined,
    speed: typeof record.speed === 'number' ? record.speed : undefined,
    stride: typeof record.stride === 'number' ? record.stride : undefined,
    rate: typeof record.rate === 'number' ? record.rate : undefined,
    gait: typeof record.gait === 'string' ? record.gait as EnvironmentAction['gait'] : undefined,
    forward: typeof record.forward === 'number' ? record.forward : undefined,
    turn: typeof record.turn === 'number' ? record.turn : undefined,
    lateral: typeof record.lateral === 'number' ? record.lateral : undefined,
    target: typeof record.target === 'string' ? record.target : undefined,
    inspectionTarget,
    visualTarget,
    vector,
    metadata: record.metadata && typeof record.metadata === 'object'
      ? record.metadata as Record<string, unknown>
      : undefined,
  };
}


function parseTaskDecision(
  value: unknown,
): { decision: EnvironmentTaskDecision | null; error: string } {
  if (value === undefined || value === null) return { decision: null, error: '' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { decision: null, error: 'taskDecision must be an object' };
  }

  const record = value as Record<string, unknown>;
  const outcome = typeof record.outcome === 'string'
    ? record.outcome.trim() as EnvironmentTaskOutcome
    : '' as EnvironmentTaskOutcome;
  if (!ENVIRONMENT_TASK_OUTCOMES.includes(outcome)) {
    return { decision: null, error: 'taskDecision outcome is not supported' };
  }

  const reason = typeof record.reason === 'string' ? record.reason.trim().slice(0, 500) : '';
  const objective = typeof record.objective === 'string'
    ? record.objective.replace(/\s+/g, ' ').trim().slice(0, 1_000)
    : '';
  if (!objective) {
    return { decision: null, error: 'taskDecision objective must be a non-empty string' };
  }
  if (typeof record.completionCriteria !== 'string' || !record.completionCriteria.trim()) {
    return { decision: null, error: 'taskDecision completionCriteria must be a non-empty string' };
  }
  const requiredCompletionBasis = typeof record.requiredCompletionBasis === 'string'
    ? record.requiredCompletionBasis.trim() as EnvironmentCompletionBasis
    : undefined;
  if (
    requiredCompletionBasis !== undefined
    && (
      !ENVIRONMENT_COMPLETION_BASES.includes(requiredCompletionBasis)
      || requiredCompletionBasis === 'none'
    )
  ) {
    return { decision: null, error: 'taskDecision requiredCompletionBasis is not supported' };
  }
  const continuationPolicy = typeof record.continuationPolicy === 'string'
    ? record.continuationPolicy.trim() as EnvironmentContinuationPolicy
    : undefined;
  if (
    continuationPolicy !== undefined
    && !ENVIRONMENT_CONTINUATION_POLICIES.includes(continuationPolicy)
  ) {
    return { decision: null, error: 'taskDecision continuationPolicy is not supported' };
  }
  const motionClass = normalizedEnvironmentMotionClass(record.motionClass);
  if (record.motionClass !== undefined && !motionClass) {
    return { decision: null, error: 'taskDecision motionClass is not supported' };
  }
  const actionPurpose = normalizedEnvironmentActionPurpose(record.actionPurpose);
  if (record.actionPurpose !== undefined && !actionPurpose) {
    return { decision: null, error: 'taskDecision actionPurpose is not supported' };
  }
  const observationSummary = typeof record.observationSummary === 'string'
    ? record.observationSummary.replace(/\s+/g, ' ').trim()
    : '';
  if (observationSummary.length > 300) {
    return { decision: null, error: 'taskDecision observationSummary exceeds 300 characters' };
  }
  const visualEvidenceMode = record.visualEvidenceMode === 'single'
    || record.visualEvidenceMode === 'comparison'
    ? record.visualEvidenceMode
    : undefined;
  if (record.visualEvidenceMode !== undefined && !visualEvidenceMode) {
    return { decision: null, error: 'taskDecision visualEvidenceMode is not supported' };
  }
  const completionEvidence = typeof record.completionEvidence === 'string'
    ? record.completionEvidence.replace(/\s+/g, ' ').trim()
    : '';
  if (completionEvidence.length > 1_000) {
    return { decision: null, error: 'taskDecision completionEvidence exceeds 1000 characters' };
  }
  return {
    decision: {
      outcome,
      reason,
      ...(typeof record.completionCriteria === 'string' && record.completionCriteria.trim()
        ? { completionCriteria: record.completionCriteria.trim() } : {}),
      objective,
      objectiveComplete: outcome === 'complete',
      ...(continuationPolicy ? { continuationPolicy } : {}),
      ...(requiredCompletionBasis ? { requiredCompletionBasis } : {}),
      ...(motionClass ? { motionClass } : {}),
      ...(actionPurpose ? { actionPurpose } : {}),
      ...(observationSummary ? { observationSummary } : {}),
      ...(visualEvidenceMode ? { visualEvidenceMode } : {}),
      ...(completionEvidence ? { completionEvidence } : {}),
    },
    error: '',
  };
}

export interface EnvironmentModelOutput {
  executionDisposition?: 'new' | 'steer' | 'cancel';
  targetExecutionId?: string;
  visualObservation?: unknown;
  response: string;
  program: EnvironmentTaskProgram | null;
  taskDecision: (Omit<EnvironmentTaskDecision, 'objectiveComplete' | 'completionCriteria'> & {
    completionCriteria: string;
  }) | null;
}

const SELECTOR_SCHEMA_STRING = { type: 'string' } as const;
const SELECTOR_SCHEMA_COMPLETION_BASES = ENVIRONMENT_COMPLETION_BASES.filter(value => value !== 'none');
const SELECTOR_SCHEMA_DECISION_PROPERTIES = {
  objective: { type: 'string', minLength: 1 },
  completionCriteria: { type: 'string', minLength: 1, description: 'Observable success condition for this objective, not merely the next movement.' },
  outcome: { type: 'string', enum: [...ENVIRONMENT_TASK_OUTCOMES], description: 'Progress of the whole objective. complete means its success condition has been met, not merely accepted or started.' },
  reason: { type: 'string', minLength: 1 },
  continuationPolicy: { type: 'string', enum: [...ENVIRONMENT_CONTINUATION_POLICIES] },
  requiredCompletionBasis: { type: 'string', enum: SELECTOR_SCHEMA_COMPLETION_BASES },
  motionClass: { type: 'string', enum: [...ENVIRONMENT_MOTION_CLASSES] },
  actionPurpose: { type: 'string', enum: [...ENVIRONMENT_ACTION_PURPOSES] },
  observationSummary: { type: 'string', maxLength: 300 },
  visualEvidenceMode: { type: 'string', enum: ['single', 'comparison'] },
  completionEvidence: { type: 'string', maxLength: 1_000 },
} as const;
const SELECTOR_SCHEMA_DECISION_REQUIRED = [
  'objective',
  'completionCriteria',
  'outcome',
  'reason',
  'continuationPolicy',
  'requiredCompletionBasis',
] as const;
const goalNumber = { type: 'number', exclusiveMinimum: 0 };
const locomotionTargetSchema = { type: 'object', additionalProperties: false,
  required: ['frameId', 'frameTimestamp', 'box'], properties: {
    frameId: { type: 'string' }, frameTimestamp: { type: 'string' }, trackId: { type: 'string' }, queryId: { type: 'string' },
    box: { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'], properties:
      Object.fromEntries(['x', 'y', 'width', 'height'].map(k => [k, { type: 'number', minimum: 0, maximum: 1 }])) },
    groundContact: { type: 'object', additionalProperties: false, required: ['x', 'y'], properties:
      Object.fromEntries(['x', 'y'].map(k => [k, { type: 'number', minimum: 0, maximum: 1 }])) } } };
const proximitySchema = { anyOf: [
  { type: 'object', additionalProperties: false, required: ['kind', 'metres', 'tolerance'], properties:
    { kind: { const: 'metric' }, metres: goalNumber, tolerance: goalNumber } },
  { type: 'object', additionalProperties: false, required: ['kind', 'boxHeight', 'tolerance'], properties:
    { kind: { const: 'imageRelative' }, boxHeight: { ...goalNumber, maximum: 1 }, tolerance: goalNumber } },
] };
const LOCOMOTION_GOAL_SCHEMA = {
  description: 'Requested locomotion endpoint or continuing target relationship, evaluated from attributed progress evidence.',
  anyOf: [
    { type: 'object', additionalProperties: false, required: ['kind', 'direction', 'metres', 'tolerance'],
      description: 'Travel the requested metric displacement from the recorded start pose within the selected tolerance.',
      properties: { kind: { const: 'distance' }, direction: { enum: ['forward', 'back', 'left', 'right'] }, metres: goalNumber, tolerance: goalNumber } },
    { type: 'object', additionalProperties: false, required: ['kind', 'degrees', 'tolerance'],
      description: 'Turn through the requested signed relative angle within the selected tolerance; positive angles turn left.',
      properties: { kind: { const: 'relativeTurn' }, degrees: { type: 'number' }, tolerance: goalNumber } },
    ...(['approach', 'follow'] as const).map(kind => ({
      description: kind === 'approach' ? 'Approach the recorded target until the selected metric or image-relative proximity condition is satisfied.'
        : 'Maintain the selected relationship to the recorded target until the selected ending condition or explicit termination.',
      anyOf: proximitySchema.anyOf.map((proximity, index) => ({ type: 'object', additionalProperties: false,
        required: ['kind', 'target', 'proximity', ...(kind === 'follow' ? ['endingCondition'] : [])],
        properties: { kind: { const: kind }, target: { ...locomotionTargetSchema,
          required: [...locomotionTargetSchema.required, ...(index === 0 ? ['groundContact'] : [])] }, proximity,
          ...(kind === 'follow' ? { endingCondition: { type: 'string', minLength: 1 } } : {}) } })),
    })),
    { type: 'object', additionalProperties: false, required: ['kind', 'target', 'completionCriteria'],
      description: 'Move while evaluating the selected target and visual completion criteria through the existing task owner.',
      properties: { kind: { const: 'visual' }, target: { type: 'string', minLength: 1 }, completionCriteria: { type: 'string', minLength: 1 } } },
  ],
};
// llama.cpp's JSON-schema-to-GBNF converter emits required fields first and then
// enforces properties declaration order on optional fields; keep gait before speed/continuous/lateral/forward/turn.
const SELECTOR_SCHEMA_ACTION_PROPERTIES = {
  type: { type: 'string', enum: [...DIRECT_ACTION_TYPES] },
  direction: SELECTOR_SCHEMA_STRING,
  target: SELECTOR_SCHEMA_STRING,
  text: SELECTOR_SCHEMA_STRING,
  units: { type: 'number' },
  amount: { type: 'number' },
  durationMs: { type: 'number' },
  vector: { type: 'object' },
  inspectionTarget: { type: 'object' },
  visualTarget: { type: 'object' },
  metadata: { type: 'object' },
  gait: { type: 'string', enum: ['walk', 'crawl', 'run', 'crab'] },
  speed: { type: 'number' },
  stride: { type: 'number' },
  rate: { type: 'number' },
  continuous: { type: 'boolean' },
  lateral: { type: 'number', minimum: -100, maximum: 100, description: 'Signed sideways gait command in percent; positive values move left.' },
  forward: { type: 'number', minimum: -100, maximum: 100 }, turn: { type: 'number', minimum: -100, maximum: 100 },
  locomotionGoal: LOCOMOTION_GOAL_SCHEMA,
} as const;

const { units: _cycleUnits, amount: _movementAmount, ...LOCOMOTION_ACTION_PROPERTIES } = SELECTOR_SCHEMA_ACTION_PROPERTIES;

function selectorActionItemSchema(
  directActionTypes: EnvironmentActionType[],
  expressions: string[],
): Record<string, unknown> {
  const nonCommandTypes = directActionTypes.filter(type => type !== 'faceExpression' && type !== 'requestMotion' && type !== 'move');
  const { locomotionGoal: _goal, ...nonCommandProperties } = SELECTOR_SCHEMA_ACTION_PROPERTIES;
  const nonCommandSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['type'],
    properties: {
      ...nonCommandProperties,
      type: { type: 'string', enum: nonCommandTypes },
    },
  };

  const variants: Record<string, unknown>[] = [];
  if (nonCommandTypes.length) variants.push(nonCommandSchema);
  // Match normalizeAction's move contract in the generation schema; normalizeAction
  // enforces protocol/control_v1.py validate_walk_controls bounds and mutual exclusion.
  if (directActionTypes.includes('move')) {
    for (const field of ['direction', 'vector']) variants.push({
      ...nonCommandSchema,
      required: ['type', field, 'locomotionGoal'],
      properties: { ...LOCOMOTION_ACTION_PROPERTIES, durationMs: { const: 0 }, continuous: { const: true }, locomotionGoal: { ...LOCOMOTION_GOAL_SCHEMA, anyOf: LOCOMOTION_GOAL_SCHEMA.anyOf.slice(0, 3) }, type: { type: 'string', enum: ['move'] } },
    });
  }
  if (directActionTypes.includes('requestMotion')) variants.push({
    type: 'object', additionalProperties: false, required: ['type', 'description'],
    properties: { type: { type: 'string', enum: ['requestMotion'] }, description: { type: 'string', minLength: 1 } },
  });
  if (directActionTypes.includes('faceExpression')) variants.push({
    type: 'object', additionalProperties: false, required: ['type', 'expression'],
    properties: { type: { type: 'string', enum: ['faceExpression'] },
      expression: expressions.length ? { type: 'string', enum: expressions } : SELECTOR_SCHEMA_STRING },
  });
  return variants.length === 1 ? variants[0] : { anyOf: variants };
}

export interface EnvironmentSelectorJsonSchemaInput {
  includeResponse?: boolean;
  activeExecutions?: EnvironmentExecutionTarget[];
  actions?: readonly string[];
  locomotion?: EnvironmentCapabilities['locomotion'];
  expressions?: readonly string[];
  visionOperations?: readonly string[];
  actionRouteSelected?: boolean;
  requireAction?: boolean;
}

export interface EnvironmentExecutionTarget {
  executionId: string;
  canSteer?: boolean;
  resumeError?: string;
}

/**
 * Provider-level structured output for the universal Environment selector.
 * It constrains output to the current adapter capability contract without
 * encoding scene content or phrase-specific behavior.
 *
 * Core validates the returned structure and route consistency before any effect
 * or objective update is committed, independently of provider schema support.
 */
export function buildEnvironmentSelectorJsonSchema(
  input: EnvironmentSelectorJsonSchemaInput = {},
): Record<string, unknown> {
  const capabilityBound = Array.isArray(input.actions);
  const advertisedActions = new Set(input.actions ?? []);
  const actionRouteSelected = input.actionRouteSelected !== false;
  const expressions = [...new Set((input.expressions ?? []).map(name => name.trim()).filter(Boolean))];
  const directActionTypes = [...DIRECT_ACTION_TYPES].filter(type => (
    actionRouteSelected
    && (!capabilityBound || advertisedActions.has(type))
    && (type !== 'faceExpression' || !capabilityBound || expressions.length > 0)
  ));
  const nonActionOutcomes = ENVIRONMENT_TASK_OUTCOMES.filter(outcome => outcome !== 'act');
  const taskDecisionObjectSchema = {
    type: 'object',
    additionalProperties: false,
    required: [...SELECTOR_SCHEMA_DECISION_REQUIRED],
    properties: {
      ...SELECTOR_SCHEMA_DECISION_PROPERTIES,
      outcome: {
        type: 'string',
        enum: actionRouteSelected || directActionTypes.length > 0
          ? [...ENVIRONMENT_TASK_OUTCOMES]
          : nonActionOutcomes,
      },
    },
  };
  const taskSchema = (properties: Record<string, unknown>, nullable = true) => {
    const decision = { ...taskDecisionObjectSchema,
      properties: { ...taskDecisionObjectSchema.properties, ...properties } };
    return {
      description: 'Durable objective state when this pass defines or changes an objective. Preserve the whole objective and its success criteria, not just the next effect.',
      ...(nullable ? { anyOf: [{ type: 'null' }, decision] } : decision),
    };
  };
  const responseProperties = input.includeResponse === false ? {} : { response: {
    ...SELECTOR_SCHEMA_STRING,
    description: 'Optional natural speech. It may accompany a selected consequence but never substitutes for a required physical or sensing action.',
  } };
  const activeExecutions = input.activeExecutions ?? [];
  const executionProperties = activeExecutions.length ? {
    executionDisposition: { type: 'string', enum: ['new', 'cancel'] },
    targetExecutionId: { type: 'string', enum: ['', ...activeExecutions.map(item => item.executionId)] },
  } : {};
  // llama.cpp preserves property order in its grammar. Choose the execution
  // target and objective state before its program, then optional speech.
  const branch = (program: unknown, decision: unknown) => ({ type: 'object', additionalProperties: false,
    required: [...Object.keys(executionProperties), 'taskDecision', 'program', ...Object.keys(responseProperties)],
    properties: { ...executionProperties, taskDecision: decision, program, ...responseProperties } });
  const alternatives: Record<string, unknown>[] = [];
  if (!input.requireAction || (!directActionTypes.length)) {
    alternatives.push(branch({ type: 'null' }, taskSchema({ outcome: { type: 'string', enum: nonActionOutcomes } })));
  }
  const steps: Record<string, unknown>[] = [];
  const action = selectorActionItemSchema(directActionTypes, expressions);
  if (directActionTypes.length) steps.push({ type: 'object', additionalProperties: false,
    required: ['kind', 'action'], properties: { kind: { const: 'action' }, action } });
  const cameraSupported = actionRouteSelected && (!capabilityBound || advertisedActions.has('captureImage'));
  const visionOperations = new Set(input.visionOperations ?? []);

  const visionFields: Record<string, Record<string, unknown>> = {
    acquire: { target: { type: 'string' }, referenceFrameId: { type: 'string',
      description: VISION_REFERENCE_FRAME_DESCRIPTION } },
    search: { labels: { type: 'array', minItems: 1, items: { type: 'string' } } },
    select: { frameId: { type: 'string' }, description: { type: 'string' },
      box: { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
        properties: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, { type: 'number', minimum: 0, maximum: 1 }])) } },
    release: {},
  };
  if (actionRouteSelected) for (const operation of ['acquire', 'search', 'select', 'release'] as const) {
    if (operation === 'acquire' ? !cameraSupported : !visionOperations.has(operation)) continue;
    const fields = visionFields[operation];
    steps.push({ type: 'object', additionalProperties: false,
      description: 'A finite vision operation. Body Control owns detector configuration; MetaHuman owns image interpretation. It does not command movement.',
      required: ['kind', 'operation', ...Object.keys(fields).filter(key => key !== 'referenceFrameId')],
      properties: { kind: { const: 'vision' }, operation: { const: operation, description: VISION_OPERATION_DESCRIPTIONS[operation] }, ...fields } });
  }
  if (cameraSupported) {
    steps.push({ type: 'object', additionalProperties: false,
      required: ['kind', 'target', 'completionCriteria', 'motion', 'candidateLabels', 'identifyEveryFrames', 'steering'],
      properties: { kind: { const: 'behavior' }, target: { type: 'string', minLength: 1 },
        completionCriteria: { type: 'string', minLength: 1 }, motion: { anyOf: [
          { type: 'null', description: 'Observe without issuing a movement command. Completion is evaluated against the selected target and completion criteria through the existing task owner.' },
          ...(directActionTypes.includes('move') ? [{ type: 'object', additionalProperties: false,
            required: ['type', 'direction', 'continuous', 'locomotionGoal'], properties: {
              ...LOCOMOTION_ACTION_PROPERTIES, durationMs: { const: 0 }, locomotionGoal: { ...LOCOMOTION_GOAL_SCHEMA, anyOf: LOCOMOTION_GOAL_SCHEMA.anyOf.slice(3) }, type: { const: 'move' }, continuous: { const: true } } }] : [])] },
        candidateLabels: { type: 'array', items: { type: 'string' } },
        identifyEveryFrames: { type: 'integer', minimum: 1 },
        steering: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
          required: ['label', 'gain'], properties: { label: { type: 'string' }, gain: { type: 'number' },
            trackId: { type: 'string', description: 'Use the selected track\'s current image position for the existing requested movement. A track ID estimates continuity and is not verified personal identity.' } } }] } } });
  }
  if (steps.length) alternatives.push(branch({ type: 'object', additionalProperties: false,
    required: ['steps'], properties: { steps: { type: 'array', minItems: 1, items: { anyOf: steps } } } },
    taskSchema({ outcome: { type: 'string', enum: ENVIRONMENT_TASK_OUTCOMES.filter(value => value !== 'complete') } }, false)));
  if (activeExecutions.some(item => item.canSteer)) alternatives.push({
    type: 'object', additionalProperties: false,
    required: ['executionDisposition', 'targetExecutionId', 'taskDecision', 'program', ...Object.keys(responseProperties)],
    properties: {
      executionDisposition: { const: 'steer' },
      targetExecutionId: { type: 'string', enum: activeExecutions.filter(item => item.canSteer).map(item => item.executionId) },
      taskDecision: { type: 'null' }, program: { type: 'null' },
      ...(input.includeResponse === false ? {} : { response: { const: '' } }),
    },
  });
  return { anyOf: alternatives };
}

export const ENVIRONMENT_SELECTOR_JSON_SCHEMA = buildEnvironmentSelectorJsonSchema();

export interface EnvironmentSelectorValidationResult {
  jsonValid: boolean;
  valid: boolean;
  errors: string[];
  value?: Omit<EnvironmentModelOutput, 'taskDecision'> & { taskDecision: EnvironmentTaskDecision | null };
}

const SELECTOR_OUTPUT_FIELDS = new Set([
  'response',
  'program',
  'taskDecision',
]);

const SELECTOR_TASK_DECISION_FIELDS = new Set([
  'outcome',
  'reason',
  'objective',
  'completionCriteria',
  'continuationPolicy',
  'requiredCompletionBasis',
  'motionClass',
  'actionPurpose',
  'observationSummary',
  'visualEvidenceMode',
  'completionEvidence',
]);

const SELECTOR_ACTION_FIELDS = new Set([
  'id',
  'sessionId',
  'type',
  'detach',
  'text',
  'direction',
  'units',
  'amount',
  'durationMs',
  'target',
  'inspectionTarget',
  'visualTarget',
  'vector',
  'locomotionGoal', 'metadata', 'continuous', 'speed', 'stride', 'rate', 'gait', 'forward', 'turn', 'lateral',
]);

/**
 * Strict deployment contract for the small Environment action selector.
 *
 * Unlike the tolerant conversational parser, this accepts only one complete
 * JSON object using the existing Environment model-output fields. Invalid or
 * partial specialist output therefore cannot authorize physical work.
 */
export function validateEnvironmentSelectorOutput(
  text: unknown,
  sessionId?: string,
  activeExecutions: EnvironmentExecutionTarget[] = [],
  includeResponse = true,
): EnvironmentSelectorValidationResult {
  if (typeof text !== 'string') {
    return {
      jsonValid: false,
      valid: false,
      errors: ['selector output must be strict JSON text'],
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    return {
      jsonValid: false,
      valid: false,
      errors: ['selector output is not strict JSON'],
    };
  }
  if (!isRecord(raw)) {
    return {
      jsonValid: true,
      valid: false,
      errors: ['selector output must be one JSON object'],
    };
  }

  const errors: string[] = [];
  const outputFields = includeResponse ? SELECTOR_OUTPUT_FIELDS : new Set(['program', 'taskDecision']);
  for (const field of outputFields) if (!(field in raw)) errors.push(`${field} is required`);
  for (const field of Object.keys(raw)) if (!outputFields.has(field) && field !== 'visualObservation'
    && !(activeExecutions.length && ['executionDisposition', 'targetExecutionId'].includes(field))) errors.push(`${field} is not an Environment model-output field`);
  if (activeExecutions.length) {
    if (!['new', 'steer', 'cancel'].includes(String(raw.executionDisposition))) errors.push('Selector must select how this input relates to existing executions');
    if (typeof raw.targetExecutionId !== 'string') errors.push('Invalid target execution');
    if (raw.executionDisposition === 'steer' || raw.executionDisposition === 'cancel') {
      const selected = activeExecutions.find(item => item.executionId === raw.targetExecutionId);
      if (!selected) errors.push('Selector selected an unknown execution');
      else if (raw.executionDisposition === 'steer' && !selected.canSteer) errors.push(selected.resumeError || 'Selected execution has no input route');
    }
    if (raw.executionDisposition === 'steer' && (raw.program !== null || raw.taskDecision !== null || (includeResponse && raw.response !== ''))) {
      errors.push('A steering handoff requires null program and taskDecision' + (includeResponse ? ' and an empty response' : ''));
    }
  }
  if (includeResponse && typeof raw.response !== 'string') errors.push('response must be a string');
  const task = parseTaskDecision(raw.taskDecision);
  if (task.error) errors.push(task.error);
  if (isRecord(raw.taskDecision)) {
    for (const field of Object.keys(raw.taskDecision)) if (!SELECTOR_TASK_DECISION_FIELDS.has(field)) errors.push(`taskDecision.${field} is not supported`);
    for (const field of SELECTOR_SCHEMA_DECISION_REQUIRED) if (!(field in raw.taskDecision)) errors.push(`taskDecision.${field} is required`);
  }
  const action = (value: unknown): Partial<EnvironmentAction> | null => {
    if (!isRecord(value)) return null;
    const fields = value.type === 'requestMotion' ? new Set(['type', 'description'])
      : value.type === 'faceExpression' ? new Set(['type', 'expression']) : SELECTOR_ACTION_FIELDS;
    if (Object.keys(value).some(key => !fields.has(key))) return null;
    return normalizeAction(value, sessionId);
  };
  let program: EnvironmentTaskProgram | null = null;
  if (raw.program !== null) {
    if (!isRecord(raw.program) || Object.keys(raw.program).some(key => key !== 'steps') || !Array.isArray(raw.program.steps) || !raw.program.steps.length) errors.push('program requires non-empty steps');
    else {
      const steps: EnvironmentTaskStep[] = [];
      for (const step of raw.program.steps) {
        if (!isRecord(step)) { errors.push('program step must be an object'); continue; }
        if (step.kind === 'action' && Object.keys(step).every(key => ['kind', 'action'].includes(key))) {
          const normalized = action(step.action);
          if (normalized?.locomotionGoal && ['visual', 'follow'].includes(normalized.locomotionGoal.kind)) { errors.push('Visual and follow locomotion require a behavior step'); continue; }
          if (normalized) steps.push({ kind: 'action', action: normalized });
          else errors.push('action step requires a typed semantic action');
        } else if (step.kind === 'vision') {
          const fields: Record<string, string[]> = { acquire: ['target', 'referenceFrameId'], search: ['labels'], select: ['frameId', 'box', 'description'], release: [] };
          try {
            if (typeof step.operation !== 'string' || !fields[step.operation]
              || Object.keys(step).some(key => !['kind', 'operation', ...fields[step.operation as string]].includes(key))) throw new Error('unsupported vision operation fields');
            if (step.operation === 'acquire' && typeof step.target === 'string' && step.target.trim()
              && (step.referenceFrameId === undefined || typeof step.referenceFrameId === 'string'))
              steps.push({ kind: 'vision', operation: 'acquire', target: step.target, ...(typeof step.referenceFrameId === 'string' ? { referenceFrameId: step.referenceFrameId } : {}) });
            else if (step.operation === 'search' && Array.isArray(step.labels) && step.labels.length
              && step.labels.every(label => typeof label === 'string' && label.trim()))
              steps.push({ kind: 'vision', operation: 'search', labels: step.labels as string[] });
            else if (step.operation === 'select' && typeof step.frameId === 'string' && typeof step.description === 'string')
              steps.push({ kind: 'vision', operation: 'select', frameId: step.frameId, description: step.description, box: normalizeEnvironmentTargetBox(step.box) });
            else if (step.operation === 'release') steps.push({ kind: 'vision', operation: 'release' });
            else throw new Error('vision operation requires its target, labels or source image selection');
          } catch (error) { errors.push(String(error)); }
        } else if (step.kind === 'behavior') {
          const motion = step.motion === null ? null : action(step.motion);
          const steering = step.steering;
          if (Object.keys(step).some(key => !['kind', 'target', 'completionCriteria', 'motion', 'candidateLabels', 'identifyEveryFrames', 'steering'].includes(key))
            || typeof step.target !== 'string' || !step.target.trim() || typeof step.completionCriteria !== 'string' || !step.completionCriteria.trim()
            || (step.motion !== null && (motion?.type !== 'move' || motion.continuous !== true || !motion.locomotionGoal || !['visual', 'follow'].includes(motion.locomotionGoal.kind))) || !Array.isArray(step.candidateLabels)
            || step.candidateLabels.some(label => typeof label !== 'string') || !Number.isInteger(step.identifyEveryFrames) || Number(step.identifyEveryFrames) < 1
            || (steering !== null && (!isRecord(steering) || typeof steering.label !== 'string' || typeof steering.gain !== 'number'
              || (steering.trackId !== undefined && typeof steering.trackId !== 'string')))) errors.push('behavior requires target, phase criteria, motion or null, candidate labels, frame cadence and steering');
          else steps.push({ kind: 'behavior', target: step.target, completionCriteria: step.completionCriteria,
            motion, candidateLabels: step.candidateLabels as string[], identifyEveryFrames: Number(step.identifyEveryFrames),
            steering: steering as { label: string; gain: number; trackId?: string } | null });
        } else errors.push('program step kind is unsupported');
      }
      if (steps.length === raw.program.steps.length) program = { steps };
    }
    if (!task.decision) errors.push('a task program requires its objective decision');
    if (task.decision?.objectiveComplete) errors.push('a newly selected program cannot establish completion before its results');
  }
  const response = typeof raw.response === 'string' ? raw.response.trim() : '';
  const handoff = activeExecutions.length > 0 && (raw.executionDisposition === 'steer' || raw.executionDisposition === 'cancel');
  if (includeResponse && !response && !program && !task.decision && !isRecord(raw.visualObservation) && !handoff) errors.push('selector output requires response, program, taskDecision, or visualObservation');
  if (!program && task.decision?.outcome === 'act') errors.push('taskDecision outcome=act requires a program');
  if (errors.length) return { jsonValid: true, valid: false, errors };
  return { jsonValid: true, valid: true, errors, value: { response, program, taskDecision: task.decision,
    ...(activeExecutions.length ? { executionDisposition: raw.executionDisposition as EnvironmentModelOutput['executionDisposition'], targetExecutionId: raw.targetExecutionId as string } : {}),
    ...(raw.visualObservation !== undefined ? { visualObservation: raw.visualObservation } : {}) } };
}

export const PLANNING_DELEGATION_DESCRIPTION = 'The additional output {"delegatePlanning":true} requests planning by the configured larger model. The larger model receives the same context and returns the existing task output. This requests planning; it does not admit an action or report completion.'

export function isPlanningDelegation(value: unknown): value is { delegatePlanning: true } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1 && (value as Record<string, unknown>).delegatePlanning === true
}
