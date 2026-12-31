import { createHash, randomUUID } from 'node:crypto';
import type {
  EmbodiedTurnOrigin,
  PendingToolDispatchItem,
} from '../../environment-interface/tool-loop.js';
import {
  describeMotionDsl,
  describeMotionIntent,
  extractToolMotionIntent,
} from '../../environment-interface/posture-intent.js';
import type {
  EnvironmentAction,
  EnvironmentCapabilities,
} from '../../environment-interface/types.js';
import type { NodeExecutionContext } from '../types.js';
import {
  checkPhysicalDispatchAvailability,
  safePrepareEnvironmentCommand,
  type BodyAvailabilityInfo,
  type ToolCallDispatchCommon,
} from './embodied-dispatch-speech.js';

export function dispatchPostureOrExpressionTool(params: {
  common: ToolCallDispatchCommon;
  origin: EmbodiedTurnOrigin;
  instruction: string;
  sessionId: string;
  capabilities: EnvironmentCapabilities | null;
  bodyInfo: BodyAvailabilityInfo;
  plannedCoarticulation?: EnvironmentAction['coarticulation'];
  concurrentTerminalEmote: boolean;
  standaloneFaceQueuedInStep: boolean;
  context: NodeExecutionContext;
}): { item: PendingToolDispatchItem; standaloneFaceQueuedInStep: boolean } {
  const {
    common, origin, instruction, sessionId, capabilities, bodyInfo,
    plannedCoarticulation, concurrentTerminalEmote, context,
  } = params;
  let { standaloneFaceQueuedInStep } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const kind = typeof args.kind === 'string' ? args.kind : '';

  if (kind === 'head_pan_tilt' && (!capabilities || !capabilities.actions.includes('look'))) {
    return {
      standaloneFaceQueuedInStep,
      item: {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: {
          status: 'unsupported_on_body',
          hint: 'This body has no dedicated head pan/tilt servos; use posture or freestyle_gesture instead.',
        },
      },
    };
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
    return {
      standaloneFaceQueuedInStep,
      item: {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { status: 'rejected', reason: postureAvail.reason, error: postureAvail.error },
      },
    };
  }

  if (kind === 'face_expression') {
    const expression = typeof args.expression === 'string' ? args.expression.trim() : '';
    if (!expression) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', error: 'face_expression requires expression' },
        },
      };
    }
    const allowedExpressions = capabilities?.expressionLibrary?.map(e => e.name) ?? [];
    if (allowedExpressions.length > 0 && !allowedExpressions.includes(expression)) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: {
            status: 'rejected',
            reason: 'expression_unavailable',
            available_expressions: allowedExpressions,
          },
        },
      };
    }
    const actionId = randomUUID();
    const useMotionLane = Boolean(standaloneFaceQueuedInStep && plannedCoarticulation && capabilities?.actions.includes('requestMotion'));
    const token = createHash('sha256').update(`${context.graphExecution!.occurrenceId}:${callId}`).digest('hex').slice(0, 32);
    const prep = useMotionLane
      ? safePrepareEnvironmentCommand(
          { id: actionId, type: 'requestMotion', sessionId, description: `face (${expression})`, dsl: `face ${expression}`,
            ...(plannedCoarticulation ? { coarticulation: plannedCoarticulation } : {}) },
          { allowedActions: ['requestMotion'], sessionId, username: context.username,
            source: origin === 'human' ? 'user' : 'autonomy', correlationId: context.graphExecution!.executionId, originatingInstruction: instruction },
        )
      : safePrepareEnvironmentCommand(
          { id: actionId, type: 'faceExpression', sessionId, expression, displayToken: token,
            displayTimeoutMs: plannedCoarticulation?.sustainFaceUntilSpeechEnd ? 15_000 : 60_000, displayBackground: false,
            ...(plannedCoarticulation ? { coarticulation: plannedCoarticulation } : {}) },
          { allowedActions: ['faceExpression'], sessionId, username: context.username,
            source: origin === 'human' ? 'user' : 'autonomy', correlationId: context.graphExecution!.executionId, originatingInstruction: instruction },
        );
    if (!prep.ok) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
        },
      };
    }
    if (!useMotionLane) standaloneFaceQueuedInStep = true;
    const prepared = prep.prepared;
    const eff = context.graphExecution!.dispatch({
      kind: 'coordinator_work', actionId: prepared.input.id,
      payload: concurrentTerminalEmote ? { ...prepared, executionScope: 'independent' as const } : prepared,
    });
    return {
      standaloneFaceQueuedInStep,
      item: {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'environment_action',
        actionId: prepared.input.id, effectId: eff.effectId, sessionId,
        requestedAction: { id: prepared.input.id, type: 'faceExpression', expression },
        ...(concurrentTerminalEmote ? { nonBlocking: true } : {}),
      },
    };
  }

  if (kind === 'posture' || kind === 'freestyle_gesture') {
    const allowedExpressions = capabilities?.expressionLibrary?.map(e => e.name) ?? [];
    const extracted = extractToolMotionIntent(args, allowedExpressions);
    if (extracted.error) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: extracted.error },
        },
      };
    }
    const rawDescription = typeof args.description === 'string' ? args.description.trim() : '';
    const description = extracted.freeFormDescription
      || rawDescription
      || (extracted.dsl ? describeMotionDsl(extracted.dsl) : '')
      || (extracted.intent ? describeMotionIntent(extracted.intent) : '');
    if (!description && !extracted.dsl) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', error: `${kind} requires a non-empty description, dsl, or preset/attitude offset` },
        },
      };
    }
    const actionId = randomUUID();
    const prep = safePrepareEnvironmentCommand(
      {
        id: actionId, type: 'requestMotion', sessionId, description,
        ...(extracted.dsl ? { dsl: extracted.dsl } : {}),
        ...(extracted.intent ? { intent: extracted.intent } : {}),
        ...(plannedCoarticulation ? { coarticulation: plannedCoarticulation } : {}),
      },
      {
        allowedActions: ['requestMotion'], sessionId, username: context.username,
        source: origin === 'human' ? 'user' : 'autonomy', correlationId: context.graphExecution!.executionId, originatingInstruction: instruction,
      },
    );
    if (!prep.ok) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
        },
      };
    }
    const prepared = prep.prepared;
    const eff = context.graphExecution!.dispatch({
      kind: 'coordinator_work', actionId: prepared.input.id,
      payload: concurrentTerminalEmote ? { ...prepared, executionScope: 'independent' as const } : prepared,
    });
    return {
      standaloneFaceQueuedInStep,
      item: {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'environment_action',
        actionId: prepared.input.id, effectId: eff.effectId, sessionId,
        requestedAction: {
          id: prepared.input.id, type: 'requestMotion', description,
          ...(extracted.dsl ? { dsl: extracted.dsl } : {}),
          ...(extracted.intent ? { intent: extracted.intent } : {}),
        },
        ...(concurrentTerminalEmote ? { nonBlocking: true } : {}),
      },
    };
  }

  if (kind === 'head_pan_tilt') {
    const actionId = randomUUID();
    const prep = safePrepareEnvironmentCommand(
      {
        id: actionId, type: 'look', sessionId,
        vector: {
          ...(typeof args.pan_deg === 'number' ? { x: args.pan_deg } : {}),
          ...(typeof args.tilt_deg === 'number' ? { y: args.tilt_deg } : {}),
        },
      },
      {
        allowedActions: ['look'], sessionId, username: context.username,
        source: origin === 'human' ? 'user' : 'autonomy', correlationId: context.graphExecution!.executionId, originatingInstruction: instruction,
      },
    );
    if (!prep.ok) {
      return {
        standaloneFaceQueuedInStep,
        item: {
          toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', reason: 'invalid_arguments', error: prep.error },
        },
      };
    }
    const prepared = prep.prepared;
    const eff = context.graphExecution!.dispatch({
      kind: 'coordinator_work', actionId: prepared.input.id, payload: prepared,
    });
    return {
      standaloneFaceQueuedInStep,
      item: {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'environment_action',
        actionId: prepared.input.id, effectId: eff.effectId, sessionId,
        requestedAction: { id: prepared.input.id, type: 'look' },
      },
    };
  }

  return {
    standaloneFaceQueuedInStep,
    item: {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: { status: 'invalid_arguments', error: `Unsupported control_posture_or_expression kind: "${kind}"` },
    },
  };
}
