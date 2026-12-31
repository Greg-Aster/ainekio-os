import { suspendStationaryEnvironmentDepthDemand } from '../../environment-interface/store.js';
import {
  emitConversationLoopActivity,
  evictCompletedGoalImages,
  summarizeEmbodiedTurnAttribution,
  type EmbodiedTerminalObjective,
  type RetainedObservationEvidence,
  type ToolCallHistoryEntry,
} from '../../environment-interface/tool-loop.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import {
  recordShortTermGoalOutcomeInForegroundMind,
  resolveEmbodiedBodyMetadata,
  resolveObservationRobotId,
} from '../../subconscious-governor/foreground-mind.js';
import type { ExecutionObjective } from '../../durable-execution/types.js';
import type { ProviderMessage } from '../../providers/types.js';
import type { NodeExecutionContext } from '../types.js';
import {
  resolveStepContinuationEnableThinking,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  buildEmbodiedStepTelemetry,
  isRecord,
  isSafeObjectKey,
  type ResolvedPendingCallResult,
} from './embodied-wait-telemetry.js';
import type {
  ReceiptCollector,
  ResumedObjectiveRef,
  SteeringNotice,
} from './embodied-wait-events.js';
import {
  buildSenseEvidence,
  buildVisualObservationPayload,
} from './embodied-wait-visual-evidence.js';

export function finalizeEmbodiedWaitStep(params: {
  state: EmbodiedDispatchStateWithObstructions;
  collector: ReceiptCollector;
  resultsByCallId: ReadonlyMap<string, ResolvedPendingCallResult>;
  messages: ProviderMessage[];
  callHistory: Record<string, ToolCallHistoryEntry>;
  goalReplacingSteering: readonly SteeringNotice[];
  resumedObjective: ResumedObjectiveRef | null;
  priorReferentFrameId: string | null;
  stepProducedReferentFrameId: string | null;
  lastMotionCompletedAt: string | null;
  observedFramesById: Record<string, RetainedObservationEvidence>;
  loopInspectedTrackIds: ReadonlySet<string>;
  loopObstructedSectors: ReadonlySet<number>;
  walkOdometryDropCount: number;
  consecutiveLocomotionStalls: number;
  latestBridgeRecord: Record<string, unknown> | null;
  attachedNewImage: boolean;
  terminal: EmbodiedTerminalObjective | null;
  context: NodeExecutionContext;
}): Record<string, unknown> {
  const {
    state, collector, resultsByCallId, callHistory, goalReplacingSteering,
    resumedObjective, lastMotionCompletedAt, loopInspectedTrackIds,
    loopObstructedSectors, walkOdometryDropCount, consecutiveLocomotionStalls,
    latestBridgeRecord, attachedNewImage, context,
  } = params;
  let {
    messages: nextMessages, priorReferentFrameId,
    stepProducedReferentFrameId, observedFramesById, terminal,
  } = params;
  const execution = context.graphExecution;
  const cancelledByUser = collector.getCancelledByUser();
  const finalPark = collector.getSubconsciousPark();
  const latestObservation = collector.getLatestObservation();
  const latestFeedback = collector.getLatestFeedback();
  const lastFrameId = collector.getLastFrameId();

  let nextInstruction = state.instruction;
  if (goalReplacingSteering.length > 0 && !cancelledByUser) {
    nextMessages = evictCompletedGoalImages(nextMessages);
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
    terminal = null;
  }

  if (cancelledByUser) {
    terminal = { status: 'cancelled', summary: 'Execution cancelled by user.' };
  } else if (finalPark) {
    terminal = {
      status: 'parked',
      summary: finalPark.reason,
      ...(finalPark.nextHint ? { next_hint: finalPark.nextHint } : {}),
    };
  }

  const telemetry = buildEmbodiedStepTelemetry({
    stepCount: state.stepCount,
    timings: state.timings,
    modelRole: state.modelRole,
    cognitiveMode: context.cognitiveMode,
    username: context.username,
  });

  const isInnerCompose = context.composeTarget === 'inner';
  const inProgressPrev = typeof execution?.task === 'function' ? execution.task() : null;
  const hasActiveMultiStepObjective = Boolean(
    resumedObjective || (inProgressPrev && !inProgressPrev.decision?.objectiveComplete),
  );
  const nextEnableThinking = resolveStepContinuationEnableThinking({
    origin: state.origin,
    pendingItems: state.pendingItems,
    lastToolCalls: state.lastToolCalls,
    liveBodyEventNotices: collector.liveBodyEventNotices,
    subconsciousSteerCount: collector.subconsciousSteerNotices.length,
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

  if (!terminal) {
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
    const nextDeliveredCount = hasMidLoopReply ? (state.spokenConversationParts ?? []).length : (state.deliveredConversationCount ?? 0);
    const midLoopRetained = hasMidLoopReply && stepDeliveryKey && priorReferentFrameId && typeof execution?.frame === 'function'
      ? execution.frame(priorReferentFrameId)
      : null;
    const midLoopVisualObservation = midLoopRetained && validEnvironmentJpegDataUrl(midLoopRetained.dataUrl)
      ? buildVisualObservationPayload(
          stepDeliveryKey!, stepSpeechText, priorReferentFrameId!, midLoopRetained,
          isSafeObjectKey(priorReferentFrameId) && Object.hasOwn(observedFramesById, priorReferentFrameId)
            ? observedFramesById[priorReferentFrameId]
            : undefined,
          'candidate',
        )
      : null;
    const nextPendingReferent = midLoopVisualObservation ? stepProducedReferentFrameId : (stepProducedReferentFrameId ?? priorReferentFrameId);
    const nextLastDeliveredKey = hasMidLoopReply && stepDeliveryKey ? stepDeliveryKey : state.lastDeliveredKey;
    const soloConversationSpeechStep = state.pendingItems.length > 0
      && state.pendingItems.every(it => it.kind === 'speak_aloud' && it.args.mode !== 'inner' && it.immediateResult?.queued === true)
      && collector.steeringNotices.length === 0
      && collector.subconsciousSteerNotices.length === 0
      && collector.liveBodyEventNotices.length === 0
      && !finalPark;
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
    if (execution && state.sessionId) {
      suspendStationaryEnvironmentDepthDemand(state.sessionId, execution.executionId);
    }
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

  if (terminal.status === 'completed') {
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

  const effectiveTerminal: EmbodiedTerminalObjective = terminal;
  const explicitFinal = isInnerCompose ? '' : (effectiveTerminal.speak_final ?? '').trim();
  const allSpokenParts = isInnerCompose ? [] : (state.spokenConversationParts ?? []);
  const accumulatedSpoken = allSpokenParts.join(' ').trim();
  const finalReply = accumulatedSpoken || explicitFinal;
  const alreadyDelivered = state.deliveredConversationCount ?? 0;
  const undeliveredParts = allSpokenParts.slice(alreadyDelivered);
  const undeliveredReply = undeliveredParts.join(' ').trim() || (alreadyDelivered === 0 ? explicitFinal : '');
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
    const now = new Date().toISOString();
    const nextTask: ExecutionObjective = {
      ...(previousTask ?? {}),
      objectiveId: resumedObjective?.objectiveId ?? previousTask?.objectiveId ?? execution.occurrenceId,
      executionId: execution.executionId,
      objective: previousTask?.desireId ? previousTask.objective : String(taskDecision.objective),
      completionCriteria: previousTask?.desireId ? previousTask.completionCriteria : String(taskDecision.completionCriteria),
      instruction: previousTask?.instruction ?? (state.instruction || String(taskDecision.objective)),
      source: previousTask?.source ?? (state.origin === 'human' ? 'user' : 'autonomy'),
      decision: {
        outcome: mappedOutcome,
        reason: effectiveTerminal.summary,
        objectiveComplete,
        ...(isParkedOutcome ? { continuationPolicy: 'parked' } : {}),
        ...(effectiveTerminal.evidence_frame_id ? { completionEvidence: effectiveTerminal.evidence_frame_id } : {}),
        ...(effectiveTerminal.next_hint ? { nextInstruction: effectiveTerminal.next_hint } : {}),
      },
      selectedAction: (latestBridgeRecord?.requestedActions as any)?.[0] ?? previousTask?.selectedAction ?? null,
      actionId: (latestBridgeRecord?.commands as any)?.[0]?.id ?? previousTask?.actionId ?? '',
      actionStatus: latestFeedback?.type ?? String(latestBridgeRecord?.status ?? mappedOutcome),
      feedback: latestFeedback
        ? {
            type: latestFeedback.type,
            actionId: latestFeedback.actionId ?? '',
            message: latestFeedback.message,
            observedAt: latestFeedback.timestamp || now,
          }
        : previousTask?.feedback ?? null,
      baselineFrame: previousTask?.baselineFrame ?? null,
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
  if (execution && state.sessionId) {
    suspendStationaryEnvironmentDepthDemand(state.sessionId, execution.executionId);
  }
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
    ? { environmentConversationResponse: undeliveredReply, environmentConversationMetadata: deliveryMetadata, environmentConversationSpeak: false }
    : null;
  const terminalFrameId = effectiveTerminal.evidence_frame_id || stepProducedReferentFrameId || priorReferentFrameId || null;
  const terminalTargetKey = hasFinalReply
    ? terminalDeliveryKey
    : (effectiveTerminal.evidence_frame_id && state.lastDeliveredKey ? state.lastDeliveredKey : undefined);
  const terminalRetained = terminalFrameId && terminalTargetKey && typeof execution?.frame === 'function'
    ? execution.frame(terminalFrameId)
    : null;
  const terminalDetectionStatus: 'candidate' | 'confirmed' | 'detected' =
    effectiveTerminal.status === 'completed' && Boolean(effectiveTerminal.evidence_frame_id)
      ? 'confirmed'
      : (isParkedOutcome ? 'candidate' : 'detected');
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
}
