import { projectRobotStatusContext } from '../../robot-status.js';
import { serializeContext } from '../../context-serialization.js';
import { projectDesireAwareness } from '../../agency/lifecycle-policy.js'
import { withVisualObservationSchema } from '../../visual-observation.js';
import { recognitionImageAssociation, projectEnvironmentVisualFrame } from '../../environment-interface/perception.js';
import type {
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/index.js';
import { defineNode } from '../types.js';
import {
  parseRobotObserverCycle,
  type RobotObserverCycleMetadata,
} from '../../robot-operator.js';
import {
  projectSelectorState,
  projectSpatialAffordances,
} from '../../environment-interface/task-selection.js';
import type { NodeSlot } from '../types.js';
import { buildRobotAutonomyControllerJsonSchema } from './autonomy-controller-parser.node.js';

const GOAL_REVIEW_OUTCOMES = ['complete', 'continue', 'wait', 'request_user', 'abandon'] as const;
const GOAL_REVIEW_COMPLETION_BASES = ['action_result', 'visual_observation', 'environment_state', 'user_input'] as const;
const GOAL_REVIEW_FIELDS = ['outcome', 'reason', 'objective', 'completionCriteria', 'requiredCompletionBasis', 'observationSummary', 'completionEvidence'] as const;

function buildRobotGoalReviewJsonSchema() {
  const baseProps = {
    reason: { type: 'string', minLength: 1, maxLength: 500 },
    objective: { type: 'string', minLength: 1, maxLength: 1_000 },
    completionCriteria: { type: 'string', minLength: 1, maxLength: 2_000 },
    requiredCompletionBasis: { type: 'string', enum: [...GOAL_REVIEW_COMPLETION_BASES] },
    observationSummary: { type: 'string', minLength: 1, maxLength: 500 },
  };
  const nextStepDesc = 'High-level intention for the next step of this objective; required to be non-empty only when outcome is continue, otherwise empty string.';
  return {
    anyOf: [
      {
        type: 'object', additionalProperties: false, required: [...GOAL_REVIEW_FIELDS, 'nextStepInstruction'],
        properties: {
          ...baseProps,
          outcome: { type: 'string', enum: ['complete'] as string[], description: 'Internal objective-lifecycle decision.' },
          completionEvidence: { type: 'string', minLength: 1, maxLength: 1_000, description: 'Concrete supplied evidence establishing completion; required to be non-empty only for outcome complete.' },
          nextStepInstruction: { type: 'string', maxLength: 1_000, description: nextStepDesc },
        },
      },
      {
        type: 'object', additionalProperties: false, required: [...GOAL_REVIEW_FIELDS, 'nextStepInstruction'],
        properties: {
          ...baseProps,
          outcome: { type: 'string', enum: ['continue'] as string[], description: 'Internal objective-lifecycle decision.' },
          completionEvidence: { type: 'string', maxLength: 1_000 },
          nextStepInstruction: { type: 'string', minLength: 1, maxLength: 1_000, description: nextStepDesc },
        },
      },
      {
        type: 'object', additionalProperties: false, required: [...GOAL_REVIEW_FIELDS, 'nextStepInstruction'],
        properties: {
          ...baseProps,
          outcome: { type: 'string', enum: GOAL_REVIEW_OUTCOMES.filter(o => o !== 'complete' && o !== 'continue') as string[], description: 'Internal objective-lifecycle decision.' },
          completionEvidence: { type: 'string', maxLength: 1_000 },
          nextStepInstruction: { type: 'string', maxLength: 1_000, description: nextStepDesc },
        },
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : '';
}

function correlationId(
  observation: EnvironmentObservation | null,
  robotObserver: RobotObserverCycleMetadata | null,
): string {
  return cleanText(robotObserver?.cycleId)
    || cleanText(observation?.metadata?.correlationId);
}

function normalizedTags(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((tag): tag is string => typeof tag === 'string' && Boolean(tag.trim()))
        .map(tag => tag.trim().toLowerCase())
    : [];
}

function narrativeIdentity(meta: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(['source', 'executionId', 'cycleId', 'operationId', 'idempotencyKey', 'memoryId', 'sourceObservationAt']
    .filter(field => meta[field] !== undefined)
    .map(field => [field, meta[field]]));
}

function consolidatedHistory(value: unknown): Array<Record<string, unknown>> {
  const messages = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.messages)
      ? value.messages
      : [];
  const history: Array<Record<string, unknown>> = [];
  for (const message of messages.filter(isRecord)) {
    const meta = isRecord(message.meta) ? message.meta : null;
    const sourceRole = cleanText(message.role).toLowerCase();
    const originalRole = cleanText(meta?.originalRole).toLowerCase();
    const isInnerDialogue = meta?.isInnerDialogue === true;
    const role = isInnerDialogue
      ? 'assistant'
      : sourceRole === 'system' || sourceRole === 'user' || sourceRole === 'assistant'
        ? sourceRole
        : '';
    const content = cleanText(message.content);
    if (!role || !content) continue;
    history.push({
      role,
      content,
      ...(typeof message.timestamp === 'number' || typeof message.timestamp === 'string'
        ? { timestamp: message.timestamp }
        : {}),
      ...(meta
        ? {
            context: {
              isInnerDialogue,
              originalRole: originalRole || null,
              dialogueSource: cleanText(meta.dialogueSource) || null,
              correlationId: cleanText(meta.correlationId) || null,
              ...narrativeIdentity(meta),
              tags: normalizedTags(meta.tags),
              taskLifecycle: meta.taskLifecycle ?? null,
            },
          }
        : {}),
    });
  }
  return history;
}

function consolidatedInnerHistory(value: unknown): Array<Record<string, unknown>> {
  const messages = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.messages)
      ? value.messages
      : [];
  return messages.filter(isRecord).flatMap(message => {
    const rawRole = cleanText(message.role).toLowerCase();
    if (rawRole === 'reasoning') return [];
    const content = cleanText(message.content);
    if (!content) return [];
    const meta = isRecord(message.meta) ? message.meta : {};
    return [{
      role: 'assistant',
      content,
      ...(typeof message.timestamp === 'number' || typeof message.timestamp === 'string'
        ? { timestamp: message.timestamp }
        : {}),
      context: {
        isInnerDialogue: true,
        ...narrativeIdentity(meta),
        originalRole: rawRole || 'reflection',
        dialogueSource: cleanText(meta.dialogueSource) || null,
        correlationId: cleanText(meta.correlationId) || null,
        tags: normalizedTags(meta.tags),
      },
    }];
  });
}

function selectedImageParts(
  images: unknown,
  frames: unknown,
): Array<{ image: Record<string, unknown>; frame: EnvironmentVisualFrame }> {
  if (!Array.isArray(images) || !Array.isArray(frames)) return [];
  return images.flatMap((image, index) => {
    const frame = frames[index];
    if (!isRecord(image) || image.type !== 'image_url') return [];
    if (!isRecord(frame) || !isRecord(image.image_url) || image.image_url.url !== frame.dataUrl) {
      throw new Error('Selected image bytes do not match their source frame');
    }
    return [{ image, frame: frame as unknown as EnvironmentVisualFrame }];
  });
}

function robotTrigger(
  observation: EnvironmentObservation | null,
  robotObserver: RobotObserverCycleMetadata | null,
): Record<string, unknown> {
  const metadata = isRecord(observation?.metadata) ? observation.metadata : null;
  const perceptionEvent = cleanText(metadata?.perceptionEvent);
  const triggerSource = cleanText(robotObserver?.triggerSource);
  const requestedBy = cleanText(robotObserver?.requestedBy);
  return {
    type: perceptionEvent || (robotObserver ? 'robot_observer' : 'environment_observation'),
    source: triggerSource || null,
    requestedBy: requestedBy || null,
    correlationId: correlationId(observation, robotObserver) || null,
    cycleId: cleanText(robotObserver?.cycleId) || null,
    step: typeof robotObserver?.step === 'number' ? robotObserver.step : null,
  };
}

function delegatedPlannerDecision(
  input: unknown,
): Record<string, unknown> | null {
  const value = isRecord(input) ? input : null;
  if (!value) return null;
  const observed = typeof value.observed === 'string' ? value.observed : '';
  const instruction = typeof value.instruction === 'string' ? value.instruction : '';
  const reason = typeof value.reason === 'string' ? value.reason : '';
  if (!observed.trim() || !instruction.trim() || !reason.trim()) return null;
  return {
    provenance: 'boredom_planner_decision',
    observed,
    instruction,
    reason,
    ...(cleanText(value.decidedAt) ? { decidedAt: cleanText(value.decidedAt) } : {}),
  };
}

function compactFeedback(observation: EnvironmentObservation): Array<Record<string, unknown>> {
  return (observation.feedback ?? []).slice(-8).map(feedback => ({
    id: feedback.id,
    timestamp: feedback.timestamp,
    type: feedback.type,
    message: cleanText(feedback.message),
    actionId: feedback.actionId ?? null,
    data: feedback.data ?? null,
  }));
}

function compactAction(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const type = cleanText(value.type);
  if (!type) return null;
  return {
    type,
    ...(cleanText(value.description) ? { description: cleanText(value.description) } : {}),
    ...(cleanText(value.direction) ? { direction: cleanText(value.direction) } : {}),
    ...(typeof value.units === 'number' ? { units: value.units } : {}),
    ...(cleanText(value.target) ? { target: cleanText(value.target) } : {}),
  };
}

function compactControllerCapabilities(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const { expressionLibrary, locomotion, ...rest } = value;
  const compactLocomotion = isRecord(locomotion)
    ? (() => {
        const { programSteps: _programSteps, ...locoRest } = locomotion;
        return locoRest;
      })()
    : locomotion;
  return {
    ...rest,
    ...(Array.isArray(expressionLibrary) ? { expressionCount: expressionLibrary.length } : {}),
    ...(compactLocomotion !== undefined ? { locomotion: compactLocomotion } : {}),
  };
}

function compactControllerState(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const { freestyleMovement: _freestyleMovement, locomotionMeasurement, gateway, ...rest } = value;
  let nextGateway = gateway;
  if (isRecord(gateway) && isRecord(gateway.selectedRobot)) {
    const sr = gateway.selectedRobot;
    const rawStatus = isRecord(sr.status) ? sr.status : null;
    const compactStatus = rawStatus
      ? Object.fromEntries(
          [
            'state', 'mode', 'face', 'vbat', 'uptime',
            'camera_ready', 'microphone_ready', 'speaker_ready', 'display_ready',
            'power_monitor_ready', 'output_ready', 'output_armed', 'output_fault',
            'speed_limited', 'timestamp',
          ]
            .filter(key => rawStatus[key] !== undefined)
            .map(key => [key, rawStatus[key]]),
        )
      : undefined;
    const rawTerminal = isRecord(sr.lastTerminal) ? sr.lastTerminal : null;
    const isCalibrationPacket = rawTerminal !== null
      && (rawTerminal.t === 'calibration' || ('joints' in rawTerminal && 'pulse_max_us' in rawTerminal));
    const { status: _s, lastTerminal: _lt, ...srRest } = sr;
    nextGateway = {
      ...gateway,
      selectedRobot: {
        ...srRest,
        ...(compactStatus && Object.keys(compactStatus).length > 0 ? { status: compactStatus } : {}),
        ...(!isCalibrationPacket && sr.lastTerminal !== undefined ? { lastTerminal: sr.lastTerminal } : {}),
      },
    };
  }
  let nextMeasurement = locomotionMeasurement;
  if (isRecord(locomotionMeasurement)) {
    const pos = isRecord(locomotionMeasurement.position) ? locomotionMeasurement.position : null;
    nextMeasurement = {
      ...(locomotionMeasurement.available !== undefined ? { available: locomotionMeasurement.available } : {}),
      ...(locomotionMeasurement.headingDeg !== undefined ? { headingDeg: locomotionMeasurement.headingDeg } : {}),
      ...(locomotionMeasurement.moving !== undefined ? { moving: locomotionMeasurement.moving } : {}),
      ...(pos
        ? {
            position: Object.fromEntries(
              ['xMeters', 'yMeters', 'headingDeg', 'confidence', 'updatedAt']
                .filter(k => pos[k] !== undefined)
                .map(k => [k, pos[k]]),
            ),
          }
        : {}),
    };
  }
  return {
    ...rest,
    ...(nextMeasurement !== undefined ? { locomotionMeasurement: nextMeasurement } : {}),
    ...(nextGateway !== undefined ? { gateway: nextGateway } : {}),
  };
}

function compactControllerRecordedActivity(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(item => {
    if (!isRecord(item) || !isRecord(item.result)) return item;
    const res = item.result;
    const rawExecutions = Array.isArray(res.executions) ? res.executions : null;
    if (!rawExecutions || rawExecutions.length === 0) {
      if (isRecord(res.workReceipt)) {
        const wr = res.workReceipt;
        return {
          ...item,
          result: {
            ...Object.fromEntries(Object.entries(res).filter(([k]) => k !== 'workReceipt')),
            workReceipt: {
              ...(wr.state !== undefined ? { state: wr.state } : {}),
              ...(wr.error !== undefined ? { error: wr.error } : {}),
            },
          },
        };
      }
      return item;
    }
    const executions = rawExecutions.map(ex => {
      if (!isRecord(ex)) return ex;
      const results = Array.isArray(ex.results)
        ? ex.results.map(r => {
            if (!isRecord(r)) return r;
            const fb = isRecord(r.feedback) ? r.feedback : null;
            return {
              ...(r.kind !== undefined ? { kind: r.kind } : {}),
              ...(r.actionId ? { actionId: r.actionId } : {}),
              ...(r.timestamp ? { timestamp: r.timestamp } : {}),
              ...(r.requested ? { requested: compactAction(r.requested) ?? r.requested } : {}),
              ...(fb
                ? {
                    feedback: {
                      type: fb.type,
                      ...(cleanText(fb.message) ? { message: cleanText(fb.message) } : {}),
                    },
                  }
                : r.result !== undefined
                  ? { result: r.result }
                  : {}),
            };
          })
        : ex.results;
      return {
        executionId: ex.executionId,
        status: ex.status,
        ...(ex.waitingReason !== undefined ? { waitingReason: ex.waitingReason } : {}),
        ...(ex.objective !== undefined ? { objective: ex.objective } : {}),
        ...(results !== undefined ? { results } : {}),
      };
    });
    const { workReceipt: _redundantReceipt, executions: _rawEx, ...restResult } = res;
    return {
      ...item,
      result: {
        ...restResult,
        executions,
      },
    };
  });
}

function compactBridgeSummary(value: unknown, sessionId: string): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const sessions = Array.isArray(value.sessions) ? value.sessions.filter(isRecord) : [];
  const selected = sessions.find(session => cleanText(session.sessionId) === sessionId)
    ?? sessions.find(session => cleanText(session.status) === 'connected')
    ?? null;
  return {
    enabled: value.enabled === true,
    updatedAt: cleanText(value.updatedAt) || null,
    sessionCount: typeof value.sessionCount === 'number' ? value.sessionCount : sessions.length,
    pendingCommandCount: typeof selected?.pendingCommandCount === 'number' ? selected.pendingCommandCount : 0,
    selectedSession: selected
      ? {
          sessionId: cleanText(selected.sessionId) || null,
          environmentId: cleanText(selected.environmentId) || null,
          adapter: cleanText(selected.adapter) || null,
          status: cleanText(selected.status) || null,
          firstSeenAt: cleanText(selected.firstSeenAt) || null,
          lastSeenAt: cleanText(selected.lastSeenAt) || null,
        }
      : null,
  };
}

function summarizeSystemIssues(value: unknown): {
  count: number;
  highestPriority: string | null;
  latestCreatedAt: string | null;
} {
  const issues = Array.isArray(value) ? value.filter(isRecord) : [];
  const priorityRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  let highestPriority: string | null = null;
  let latestCreatedAt: string | null = null;
  let latestTimestamp = -Infinity;
  for (const issue of issues) {
    const priority = cleanText(issue.priority);
    if (priority && (highestPriority === null || (priorityRank[priority] ?? 99) < (priorityRank[highestPriority] ?? 99))) {
      highestPriority = priority;
    }
    const createdAt = cleanText(issue.createdAt);
    const ts = Date.parse(createdAt);
    if (createdAt && (latestCreatedAt === null || (Number.isFinite(ts) && ts > latestTimestamp))) {
      latestCreatedAt = createdAt;
      if (Number.isFinite(ts)) latestTimestamp = ts;
    }
  }
  return {
    count: issues.length,
    highestPriority,
    latestCreatedAt,
  };
}

/**
 * Turn canonical Robot Buffer records into a small, correlated action ledger.
 * This is action evidence; conversation and memories are intentionally absent.
 */
function verifiedActionHistory(value: unknown): Array<Record<string, unknown>> {
  const messages = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.messages)
      ? value.messages
      : [];
  const actions = new Map<string, Record<string, unknown>>();
  let anonymousIndex = 0;

  for (const message of messages.filter(isRecord)) {
    const meta = isRecord(message.meta) ? message.meta : null;
    const record = isRecord(meta?.bridgeRecord) ? meta.bridgeRecord : null;
    if (!record) continue;
    const timestamp = typeof message.timestamp === 'number' || typeof message.timestamp === 'string'
      ? message.timestamp
      : undefined;

    if (record.direction === 'inbound') {
      const action = isRecord(record.action) ? record.action : null;
      const actionId = cleanText(record.actionId) || cleanText(action?.id);
      if (!actionId) continue;
      const prior = actions.get(actionId) ?? { actionId };
      actions.set(actionId, {
        ...prior,
        requested: compactAction(action) ?? prior.requested,
        status: cleanText(record.status) || 'reported',
        result: cleanText(record.message) || undefined,
        completedAt: timestamp,
        verified: true,
      });
      continue;
    }

    const commands = Array.isArray(record.commands) ? record.commands.filter(isRecord) : [];
    for (const command of commands) {
      const actionId = cleanText(command.id) || `outbound-${anonymousIndex++}`;
      actions.set(actionId, {
        actionId,
        requested: compactAction(command),
        status: cleanText(command.status) || cleanText(record.status) || 'queued',
        correlationId: cleanText(command.correlationId)
          || cleanText(record.correlationId)
          || undefined,
        requestedAt: timestamp,
        verified: false,
      });
    }
  }

  return [...actions.values()].filter(entry => entry.requested);
}

type RobotOperatorContextContract = 'goal_review' | 'autonomy_controller';

const CONTEXT_OUTPUTS: NodeSlot[] = [
  { name: 'frames', type: 'array', description: 'Exact source frames attached to this model call' },
  { name: 'messages', type: 'array', description: 'Multimodal messages for this workflow LLM' },
  { name: 'jsonSchema', type: 'object', description: 'Structured output contract for this workflow LLM' },
  { name: 'context', type: 'object', description: 'Inspectable context summary' },
  { name: 'stimulusReady', type: 'boolean', description: 'Whether correlated image or action-result evidence is available' },
  { name: 'valid', type: 'boolean', description: 'Whether context construction succeeded' },
  { name: 'error', type: 'string', description: 'Visible input error' },
];

const COMMON_CONTEXT_INPUTS: Record<string, NodeSlot> = {
  contextSelection: { name: 'contextSelection', type: 'object', optional: true, description: 'Context sources selected by the Intent Orchestrator.' },
  persona: { name: 'persona', type: 'object', optional: true, description: 'Active persona supplied by Persona Loader.' },
  conversationSelection: { name: 'conversationSelection', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
  innerSelection: { name: 'innerSelection', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
  memorySelection: { name: 'memorySelection', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
  sourceContext: { name: 'sourceContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
  observationHistory: { name: 'observationHistory', type: 'array', optional: true, description: 'Image-linked interpretations supplied by Observation History' },
  execution: { name: 'execution', type: 'object', optional: true, description: 'Checkpointed task and ordered events from Current Execution' },
  fullInstruction: { name: 'fullInstruction', type: 'string', optional: true, description: 'Graph-owned instructions for this one LLM task' },
  instruction: { name: 'instruction', type: 'string', description: 'Graph-owned instructions for this one LLM task' },
  observation: { name: 'observation', type: 'object', optional: true, description: 'Environment Bridge observation supplied to this workflow' },
  bridgeSummary: { name: 'bridgeSummary', type: 'object', optional: true, description: 'Current Environment Bridge connection and session summary' },
  images: { name: 'images', type: 'array', optional: true, description: 'Validated image content parts' },
  frames: { name: 'frames', type: 'array', optional: true, description: 'Validated visual frame metadata' },
  conversationHistory: { name: 'conversationHistory', type: 'array', optional: true, description: 'Conversation entries selected by the connected Buffer History node' },
  innerHistory: { name: 'innerHistory', type: 'array', optional: true, description: 'Private reflection entries selected by the connected Buffer History node' },
  actionHistory: { name: 'actionHistory', type: 'array', optional: true, description: 'Robot Buffer entries used as verified prior-action evidence' },
  personaText: { name: 'personaText', type: 'string', optional: true, description: 'Formatted active persona' },
  selectedMemoryContext: { name: 'selectedMemoryContext', type: 'array', optional: true, description: 'Selected memories retrieved for this assessment.' },
  activeExecutions: { name: 'activeExecutions', type: 'array', optional: true, description: 'Current executions with their recorded objective, state and input capability.' },
  memoryContext: { name: 'memoryContext', type: 'array', optional: true, description: 'Historical memories supplied as inspiration, never current-world evidence' },
  robotStatus: { name: 'robotStatus', type: 'object', optional: true, description: 'Canonical Robot Status snapshot' },
  activeDesires: { name: 'activeDesires', type: 'array', optional: true, description: 'Active Agency Desire summaries selected by the connected node' },
  activationState: { name: 'activationState', type: 'object', optional: true },
  availableTasks: { name: 'availableTasks', type: 'array', optional: true, description: 'Catalog-backed operations available to Active Operator' },
  autonomyActivityHistory: { name: 'autonomyActivityHistory', type: 'array', optional: true, description: 'Terminal receipts selected by Recent Autonomy Activity' },
  robotObserver: { name: 'robotObserver', type: 'object', optional: true, description: 'Current Robot Operator cycle' },
  plannerDecision: { name: 'plannerDecision', type: 'object', optional: true, description: 'Planner-authored intention delegated to Robot Autonomy Executor' },
  delegatedMemories: { name: 'delegatedMemories', type: 'array', optional: true, description: 'Historical memories delegated with a planner intention' },
  actionContext: { name: 'actionContext', type: 'object', optional: true, description: 'Work Coordinator action record matched to the returned robot report' },
  sourceObservationAt: { name: 'sourceObservationAt', type: 'string', optional: true, description: 'Timestamp of the bridge observation that started this cycle' },
  currentVisualEvidence: { name: 'currentVisualEvidence', type: 'boolean', optional: true, description: 'Whether Environment Image Input verified the attached frame for this decision' },
};

function contextInputs(...names: string[]): NodeSlot[] {
  return ['execution', 'observationHistory', ...names].map(name => COMMON_CONTEXT_INPUTS[name]);
}

async function buildRobotOperatorContext(
  inputs: Record<string, any>,
  outputContract: RobotOperatorContextContract,
) {
    const selected = Array.isArray(inputs.contextSelection?.contextSources)
      ? new Set<string>(inputs.contextSelection.contextSources) : null;
    if (selected) {
      inputs = { ...inputs };
      for (const [source, fields] of Object.entries({
        conversationHistory: ['conversationHistory'], innerDialogue: ['innerHistory'], robotActions: ['actionHistory'],
        memory: ['memoryContext', 'selectedMemoryContext', 'delegatedMemories'], robotStatus: ['robotStatus'],
        executionContext: ['execution', 'activeExecutions'], activityHistory: ['autonomyActivityHistory'],
        observationHistory: ['observationHistory'], desires: ['activeDesires'], vision: ['images', 'frames', 'currentVisualEvidence'],
      })) if (!selected.has(source)) for (const field of fields) delete inputs[field];
      if (outputContract !== 'autonomy_controller' && ![...selected].some(source => source.startsWith('persona.'))) delete inputs.personaText;
      if (!selected.has('environment')) {
        const observation = inputs.observation;
        inputs.observation = observation ? {
          sessionId: observation.sessionId,
          timestamp: observation.timestamp,
          metadata: observation.metadata,
          ...(observation.capabilities ? { capabilities: observation.capabilities } : {}),
        } : undefined;
        delete inputs.bridgeSummary;
      }
    }
    const suppliedObservation = isRecord(inputs.observation)
      ? inputs.observation as unknown as EnvironmentObservation
      : null;
    const baseInstruction = cleanText(inputs.instruction);
    const instruction = outputContract === 'autonomy_controller' && inputs.activationState?.mode === 'full'
      ? (cleanText(inputs.fullInstruction) || baseInstruction)
      : baseInstruction;
    const robotObserver = parseRobotObserverCycle(inputs.robotObserver);
    const invalid = (error: string) => ({
      messages: [],
      jsonSchema: null,
      context: null,
      stimulusReady: false,
      valid: false,
      error,
    });
    if (!instruction) return invalid('Robot Operator context requires instructions from a connected text input node.');

    const observation = suppliedObservation;
    if (outputContract !== 'autonomy_controller' && !observation?.sessionId) {
      return invalid('Robot Operator context requires a robot observation with a session ID for the selected route.');
    }

    const innerContext = consolidatedInnerHistory(inputs.innerHistory);
    const innerEntryKeys = new Set(innerContext.map(entry => (
      isRecord(entry.context) ? cleanText(entry.context.idempotencyKey) : ''
    )).filter(Boolean));
    const availableConversation = consolidatedHistory(inputs.conversationHistory)
      .filter(entry => !(
        isRecord(entry.context) && entry.context.isInnerDialogue === true
        && innerEntryKeys.has(cleanText(entry.context.idempotencyKey))
      ));
    const recentContext = [...availableConversation, ...innerContext];
    const allActionHistory = verifiedActionHistory(inputs.actionHistory);
    const innerContextCount = recentContext.filter(entry => (
      isRecord(entry.context) && entry.context.isInnerDialogue === true
    )).length;
    const personaText = typeof inputs.personaText === 'string'
      ? inputs.personaText.trim()
      : '';
    const suppliedMemories = Array.isArray(inputs.memoryContext)
      ? inputs.memoryContext
      : [];
    const delegatedMemories = Array.isArray(inputs.delegatedMemories)
      ? inputs.delegatedMemories
      : [];
    // The connected memory owner selects records. Preserve complete content and attribution,
    // including separate records with identical text from different speakers or times.
    const selectedMemories = outputContract === 'autonomy_controller' && inputs.activationState?.mode === 'full'
      && Array.isArray(inputs.selectedMemoryContext) ? inputs.selectedMemoryContext : [];
    const memoryContext = [...suppliedMemories, ...delegatedMemories, ...selectedMemories];
    const selectedEvidence = inputs.currentVisualEvidence === true
      ? selectedImageParts(inputs.images, inputs.frames)
      : [];
    const images = selectedEvidence.map(item => item.image);
    const selectedFrames = selectedEvidence.map(item => item.frame);
    const frames = selectedFrames.map(projectEnvironmentVisualFrame);
    const trigger = robotTrigger(observation, robotObserver);
    const plannerDecision = delegatedPlannerDecision(inputs.plannerDecision);
    const cycleId = cleanText(trigger.cycleId);
    const latestActionContext = isRecord(inputs.actionContext)
      ? inputs.actionContext
      : null;
    const reportedActionId = cleanText(observation?.metadata?.actionId);
    const currentActionContext = latestActionContext
      && reportedActionId
      && cleanText(latestActionContext.actionId) === reportedActionId
      ? latestActionContext
      : null;
    const currentActionId = cleanText(currentActionContext?.actionId);
    const actionHistory = currentActionId
      ? allActionHistory.filter(entry => cleanText(entry.actionId) !== currentActionId)
      : allActionHistory;
    const latestActionAlreadyInHistory = latestActionContext
      ? allActionHistory.some(entry => (
          cleanText(entry.actionId) === cleanText(latestActionContext.actionId)
        ))
      : false;
    const historicalLatestAction = latestActionContext
      && !currentActionContext
      && !latestActionAlreadyInHistory
      ? latestActionContext
      : null;
    const projectedRobotStatus = isRecord(inputs.robotStatus)
      ? projectRobotStatusContext(inputs.robotStatus)
      : null;
    if (isRecord(projectedRobotStatus) && isRecord(projectedRobotStatus.live)
      && isRecord(projectedRobotStatus.live.recognition)) {
      const recognition = projectedRobotStatus.live.recognition;
      projectedRobotStatus.live = {
        ...projectedRobotStatus.live,
        recognition: {
          ...recognition,
          ...recognitionImageAssociation(
            isRecord(recognition.sourceFrame) ? recognition.sourceFrame : null,
            selectedFrames,
          ),
        },
      };
    }
    const robotStatus = projectedRobotStatus
      && (outputContract === 'autonomy_controller' || outputContract === 'goal_review')
      ? Object.fromEntries(Object.entries(projectedRobotStatus).filter(([key]) => key !== 'agency'))
      : projectedRobotStatus;
    const bridgeSummary = outputContract === 'autonomy_controller'
      ? compactBridgeSummary(inputs.bridgeSummary, cleanText(observation?.sessionId))
      : null;
    const activeDesires = (outputContract === 'autonomy_controller' || outputContract === 'goal_review')
      && Array.isArray(inputs.activeDesires)
      ? projectDesireAwareness(inputs.activeDesires, 5, {
          includeNascent: outputContract === 'autonomy_controller',
          includeStrength: outputContract === 'autonomy_controller',
          includeRecommendedOperation: outputContract === 'autonomy_controller',
        })
      : [];
    const availableTasks = outputContract === 'autonomy_controller' && Array.isArray(inputs.availableTasks)
      ? inputs.availableTasks.filter(isRecord).map(({ id, name, description, kind }) => ({ id, name, description, kind }))
      : [];
    const autonomyActivityHistory = (outputContract === 'autonomy_controller' || outputContract === 'goal_review')
      && Array.isArray(inputs.autonomyActivityHistory)
      ? inputs.autonomyActivityHistory.filter(isRecord)
      : [];
    // Several finite activities can share one durable execution. Send its
    // outcome once rather than copying the same task and receipt into each row.
    const activityExecutions: Record<string, unknown> = {};
    const compactActivityHistory = autonomyActivityHistory.map(activity => {
      if (!isRecord(activity.result) || !Array.isArray(activity.result.executions)) return activity;
      const { executions, ...result } = activity.result;
      const executionIds = executions.filter(isRecord).map(execution => {
        const id = String(execution.executionId);
        activityExecutions[id] = execution;
        return id;
      });
      return { ...activity, result: { ...result, executionIds } };
    });
    const executionId = cleanText(inputs.execution?.executionId);
    const taskNarrative = recentContext.filter(entry => (
      isRecord(entry.context) && (
        Boolean(cycleId) && cleanText(entry.context.correlationId) === cycleId
        || Boolean(executionId) && cleanText(entry.context.executionId) === executionId
      )
    ));
    const backgroundNarrative = recentContext.filter(entry => !taskNarrative.includes(entry));
    const reflectionTrigger = false;
    const feedback = currentActionId && observation
      ? compactFeedback(observation).filter(item => item.actionId === currentActionId)
      : [];
    const visualEvidenceVerified = images.length > 0 && inputs.currentVisualEvidence === true;
    const stimulusReady = visualEvidenceVerified || feedback.length > 0;
    const baseCapabilities = observation?.capabilities ?? null;
    const spatialAffordances = isRecord(observation?.state)
      ? projectSpatialAffordances((observation.state as Record<string, unknown>).spatialCuriosity)
      : undefined;
    const projectedState = projectSelectorState(observation?.state);
    const stimulus = {
      trigger,
      ...(observation
        ? {
            observedAt: observation.timestamp,
            stateObservedAt: cleanText(inputs.sourceObservationAt) || observation.timestamp,
            state: (outputContract === 'autonomy_controller'
              ? compactControllerState(projectedState)
              : projectedState) ?? null,
            ...(spatialAffordances ? { spatialAffordances } : {}),
            location: observation.location ?? null,
            map: observation.map ?? null,
            capabilities: outputContract === 'autonomy_controller'
              ? compactControllerCapabilities(baseCapabilities)
              : { ...baseCapabilities },
            text: (observation.text ?? []).slice(-8).map(event => ({
              source: event.source,
              sender: event.senderName ?? event.senderId ?? null,
              text: cleanText(event.text),
              timestamp: event.timestamp,
            })),
          }
        : {}),
      feedback,
      verifiedCurrentAction: currentActionContext,
      visualEvidence: {
        attached: images.length > 0,
        verifiedForDecision: visualEvidenceVerified,
        frames,
      },
    };
    const supportingMemoryContext = reflectionTrigger ? [] : memoryContext;
    const contextEnvelope = {
      ...(inputs.activationState ? { activeOperator: {
        mode: inputs.activationState.mode, assessedAt: inputs.activationState.assessedAt,
        localTime: inputs.activationState.localTime, timeZone: inputs.activationState.timeZone,
        bodyConnection: inputs.activationState.bodyConnection,
        ...(inputs.activationState.inactivity !== undefined ? { inactivity: inputs.activationState.inactivity } : {}),
        systemIssues: Array.isArray(inputs.activationState.systemIssues)
          ? inputs.activationState.systemIssues.map((item: unknown) => {
              if (!isRecord(item)) return item;
              const { history: _history, ...issue } = item;
              return issue;
            })
          : inputs.activationState.systemIssues,
        operations: inputs.activationState.operations?.map(({ lastAssessment, recordedActivity, ...operation }: Record<string, unknown>) => operation),
        ...(!selected || selected.has('activityHistory') ? { history: inputs.activationState.operations?.map(({ id, lastAssessment, recordedActivity }: Record<string, unknown>) => ({
          operationId: id, lastAssessment, ...(!selected ? { recordedActivity: compactControllerRecordedActivity(recordedActivity) } : {}),
        })) } : {}),
        ...(inputs.activationState.mode === 'full' && inputs.activationState.previous ? {
          previousDecision: {
            executionId: inputs.activationState.previous.executionId,
            assessedAt: inputs.activationState.previous.assessedAt,
            mode: inputs.activationState.previous.mode,
            ...(inputs.activationState.previous.assessmentReason !== undefined
              ? { assessmentReason: inputs.activationState.previous.assessmentReason } : {}),
            updates: inputs.activationState.previous.updates,
            memoryRequest: inputs.activationState.previous.memoryRequest,
          },
        } : {}),
      } } : {}),
      ...(outputContract === 'goal_review' ? {
        originatingInstruction: {
          content: inputs.execution?.task?.instruction ?? null,
          source: inputs.execution?.task?.source ?? null,
        },
      } : {}),
      execution: inputs.execution ?? null,
      ...(outputContract === 'autonomy_controller' ? { activeExecutions: inputs.activeExecutions ?? [] } : {}),
      ...(Array.isArray(inputs.observationHistory) && inputs.observationHistory.length
        ? { observationHistory: inputs.observationHistory } : {}),
      ...(availableTasks.length && !inputs.activationState ? { availableTasks } : {}),
      robotOperatorContext: {
        activePersona: personaText || null,
        ...(robotStatus
          ? {
              robotStatus: {
                provenance: 'profile_robot_status_snapshot',
                state: robotStatus,
              },
            }
          : {}),
        ...(bridgeSummary
          ? {
              environmentBridge: {
                provenance: 'environment_bridge_state',
                state: bridgeSummary,
              },
            }
          : {}),
        ...(autonomyActivityHistory.length > 0
          ? {
              recentAutonomyActivity: {
                provenance: 'canonical_execution_and_work_coordinator_history',
                entries: compactActivityHistory,
                executions: activityExecutions,
              },
            }
          : {}),
        ...(recentContext.length > 0
          ? {
              correlatedTaskNarrative: taskNarrative,
              recentNarrativeContext: {
                provenance: 'canonical_conversation_history',
                evidenceStatus: 'narrative_only',
                includesUnifiedInnerContext: innerContextCount > 0,
                entries: backgroundNarrative,
              },
            }
          : {}),
        verifiedActionHistory: {
          provenance: 'canonical_robot_buffer',
          entries: actionHistory,
        },
        ...(activeDesires.length > 0 || (outputContract === 'autonomy_controller' && Array.isArray(inputs.activeDesires))
          ? {
              activeDesires: {
                provenance: 'canonical_agency_storage',
                purpose: 'Awareness only. Select Desire Agent to progress eligible work; owner_input items await the user. Do not turn these summaries into robot instructions.',
                entries: activeDesires,
              },
            }
          : {}),
        ...(historicalLatestAction
          ? {
              recentActionContext: {
                provenance: 'latest_environment_action_context',
                currentEvidence: false,
                entry: historicalLatestAction,
              },
            }
          : {}),
        ...(supportingMemoryContext.length > 0
          ? {
              sampledMemories: {
                provenance: 'historical_memory_inspiration',
                currentEvidence: false,
                entries: supportingMemoryContext,
              },
            }
          : {}),
      },
      robotStimulus: stimulus,
      ...(plannerDecision ? { plannerDecision } : {}),
      ...(reflectionTrigger
        ? {
            reflectionMaterial: {
              provenance: 'historical_memory_inspiration',
              currentEvidence: false,
              entries: memoryContext,
            },
          }
        : {}),
    };
    const envelopeText = serializeContext(contextEnvelope, outputContract === 'autonomy_controller');
    const userContent = images.length > 0
      ? [{ type: 'text', text: `Attached robot-camera evidence is described by robotStimulus.visualEvidence.\n${envelopeText}` }, ...images]
      : envelopeText;

    return {
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: userContent },
      ],
      selectedContext: { sources: { ...(inputs.sourceContext?.sources ?? {}), ...(inputs.conversationSelection?.sources ?? {}), ...(inputs.innerSelection?.sources ?? {}), ...(inputs.memorySelection?.sources ?? {}),
        ...(selected?.has('vision') ? { vision: { value: { frames: selectedFrames, current: inputs.currentVisualEvidence === true }, scope: { sessionId: suppliedObservation?.sessionId } } } : {}),
        ...(Object.prototype.hasOwnProperty.call(inputs, 'persona') && (outputContract === 'autonomy_controller'
          || [...(selected ?? [])].some(source => source.startsWith('persona.'))) ? { persona: { value: inputs.persona, scope: {} } } : {}),
      } },
      frames: selectedFrames,
      jsonSchema: outputContract === 'autonomy_controller'
        ? buildRobotAutonomyControllerJsonSchema(inputs.availableTasks ?? [], inputs.activationState?.mode, inputs.activationState?.previous?.levels, inputs.activeExecutions ?? [])
        : withVisualObservationSchema(buildRobotGoalReviewJsonSchema(), selectedFrames),
      context: {
        instruction,
        stimulus,
        recentContext,
        taskNarrativeCount: taskNarrative.length,
        personaIncluded: Boolean(personaText),
        recentContextCount: recentContext.length,
        innerContextCount,
        actionHistoryCount: actionHistory.length,
        historicalLatestActionIncluded: Boolean(historicalLatestAction),
        memoryContextCount: memoryContext.length,
        robotStatusIncluded: Boolean(robotStatus),
        bridgeSummaryIncluded: Boolean(bridgeSummary),
        activeDesireCount: activeDesires.length,
        availableTaskCount: availableTasks.length,
        autonomyActivityCount: autonomyActivityHistory.length,
        plannerDecisionIncluded: Boolean(plannerDecision),
        reflectionMaterialIncluded: reflectionTrigger && memoryContext.length > 0,
        imageCount: images.length,
        environmentIncluded: Boolean(observation),
        selectorInvoked: true,
      },
      stimulusReady,
      valid: true,
      error: '',
    };
}

function fixedContextNode(
  id: string,
  name: string,
  description: string,
  inputs: NodeSlot[],
  outputContract: RobotOperatorContextContract,
) {
  return defineNode({
    id,
    name,
    category: 'operator',
    inputs: outputContract === 'autonomy_controller' ? inputs.map(input => input.name === 'instruction' ? { ...input, optional: true } : input) : inputs,
    outputs: outputContract === 'autonomy_controller'
      ? [...CONTEXT_OUTPUTS, { name: 'request', type: 'string', description: 'Compact trigger and source availability for context selection.' },
        { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' }, { name: 'fullMode', type: 'boolean', description: 'Whether this assessment uses Full Autonomy mode.' }]
      : CONTEXT_OUTPUTS,
    properties: outputContract === 'autonomy_controller' ? { contextPurpose: 'assessment' } : {},
    propertySchemas: outputContract === 'autonomy_controller' ? { contextPurpose: { type: 'select', label: 'Context Purpose', default: 'assessment',
      description: 'Build the assessment context or the request that selects its sources.', options: ['assessment', 'selection'] } } : {},
    description,
    async execute(nodeInputs, _context, properties) {
      if (outputContract === 'autonomy_controller' && properties?.contextPurpose === 'selection') {
        return { request: JSON.stringify({ trigger: nodeInputs.robotObserver ?? null,
          sourceObservationAt: nodeInputs.sourceObservationAt ?? null,
          previousMemoryRequest: nodeInputs.activationState?.previous?.memoryRequest ?? null,
          mode: nodeInputs.activationState?.mode, localTime: nodeInputs.activationState?.localTime,
          timeZone: nodeInputs.activationState?.timeZone,
          bodyConnection: nodeInputs.activationState?.bodyConnection,
          ...(nodeInputs.activationState?.inactivity !== undefined ? { inactivity: nodeInputs.activationState.inactivity } : {}),
          systemIssues: summarizeSystemIssues(nodeInputs.activationState?.systemIssues),
          activePersona: typeof nodeInputs.personaText === 'string' ? nodeInputs.personaText.trim() || null : null,
          operations: nodeInputs.activationState?.operations?.map((operation: any) => ({ id: operation.id, name: operation.name,
            activation: operation.activation, assessedAt: operation.lastAssessment?.assessedAt,
            ...(operation.activitySummary ? { activitySummary: operation.activitySummary } : {}) })),
          sourceAvailability: { persona: Boolean(nodeInputs.personaText?.trim()), conversationHistory: true, innerDialogue: true, robotActions: true,
            memory: true, robotStatus: true, environment: Boolean(nodeInputs.observation),
            vision: nodeInputs.observation?.state?.camera?.ready ?? nodeInputs.observation?.capabilities?.actions?.includes('captureImage') ?? false,
            executionContext: true, activityHistory: true, observationHistory: true, desires: true },
        }) };
      }
      const result = await buildRobotOperatorContext(nodeInputs, outputContract);
      return outputContract === 'autonomy_controller'
        ? { ...result, fullMode: nodeInputs.activationState?.mode === 'full' }
        : result;
    },
  });
}

export const robotGoalReviewContextNode = fixedContextNode(
  'robot_goal_review_context',
  'Robot Goal Review Context',
  'Builds current objective, outcome, narrative, persona, desire, and evidence context for one goal review.',
  contextInputs(
    'instruction', 'observation', 'images', 'frames', 'conversationHistory', 'innerHistory',
    'actionHistory', 'personaText', 'robotStatus', 'activeDesires', 'robotObserver',
    'sourceObservationAt', 'currentVisualEvidence', 'availableTasks', 'autonomyActivityHistory',
  ),
  'goal_review',
);

export const robotAutonomyControllerContextNode = fixedContextNode(
  'robot_autonomy_controller_context',
  'Robot Autonomy Controller Context',
  'Builds one activation assessment package from current status, bridge facts, selected histories, persona, desires, task meanings, and prior task receipts.',
  contextInputs(
    'instruction', 'observation', 'bridgeSummary', 'images', 'frames', 'conversationHistory',
    'innerHistory', 'actionHistory', 'personaText', 'memoryContext', 'robotStatus', 'activeDesires',
    'availableTasks', 'activationState', 'contextSelection', 'persona', 'sourceContext', 'conversationSelection', 'innerSelection', 'memorySelection', 'fullInstruction', 'autonomyActivityHistory', 'activeExecutions', 'selectedMemoryContext', 'robotObserver', 'sourceObservationAt',
    'currentVisualEvidence',
  ),
  'autonomy_controller',
);
