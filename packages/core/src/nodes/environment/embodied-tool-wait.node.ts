import { defineNode } from '../types.js';
import { getLatestEnvironmentObservation } from '../../environment-interface/store.js';
import type { RetainedObservationEvidence } from '../../environment-interface/tool-loop.js';
import type { EnvironmentObservation } from '../../environment-interface/types.js';
import type { ProviderMessage } from '../../providers/types.js';
import {
  applyObstructedSectorsToSpatialCuriosity,
  normalizeSectorList,
  projectSpatialCuriosityWithLoopState,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS,
  copySafeFrameMap,
  countConsecutiveLocomotionStalls,
  countConsecutiveWalkOdometryDrops,
  countTrailingInPlaceTurns,
  filterPlausiblePassiveDetections,
  isImplausibleCompanionAffordanceLabel,
  isRecord,
  isTrackPresentInCurrentView,
  isWalkOdometryDropError,
  type ResolvedPendingCallResult,
} from './embodied-wait-telemetry.js';
import {
  createReceiptCollector,
  extractResumedObjective,
  parseTtsDeliveryInputs,
} from './embodied-wait-events.js';
import { executePendingActiveTaskItems } from './embodied-wait-locomotion.js';
import {
  appendStepToolResultMessages,
  resolveRemainingPendingItemReceipts,
} from './embodied-wait-outcomes.js';
import { finalizeEmbodiedWaitStep } from './embodied-wait-finalize.js';

export {
  IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS,
  applyObstructedSectorsToSpatialCuriosity,
  countConsecutiveLocomotionStalls,
  countConsecutiveWalkOdometryDrops,
  countTrailingInPlaceTurns,
  filterPlausiblePassiveDetections,
  isImplausibleCompanionAffordanceLabel,
  isTrackPresentInCurrentView,
  isWalkOdometryDropError,
  projectSpatialCuriosityWithLoopState,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
};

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
    const initialMessages: ProviderMessage[] = Array.isArray(state.messages) ? state.messages : [];
    const callHistory = state.callHistory ?? {};
    const priorStepFrameId = state.lastFrameId ?? null;
    const fallbackObservation = (isRecord(inputs.observation)
      ? inputs.observation
      : (isRecord((context as Record<string, unknown>).environmentObservation)
        ? (context as Record<string, unknown>).environmentObservation
        : null)) as EnvironmentObservation | null;
    const initialObservation: EnvironmentObservation | null = (state.sessionId
      ? getLatestEnvironmentObservation(state.sessionId) ?? null
      : null) ?? fallbackObservation;

    const resumedObjective = extractResumedObjective(context as Record<string, unknown>);
    const ttsBinding = parseTtsDeliveryInputs(inputs);
    const collector = createReceiptCollector({
      state,
      messages: initialMessages,
      ttsBinding,
      initialLastFrameId: priorStepFrameId,
      initialLatestObservation: initialObservation,
      context,
    });

    const resultsByCallId = new Map<string, ResolvedPendingCallResult>();
    const observedFramesById: Record<string, RetainedObservationEvidence> = copySafeFrameMap(state.observedFramesById);
    const loopInspectedTrackIds = new Set<string>(
      (state.inspectedTrackIds ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
    );
    const loopObstructedSectors = new Set<number>(normalizeSectorList(state.obstructedSectors));
    const initialWalkDrops = typeof state.walkOdometryDropCount === 'number'
      && Number.isFinite(state.walkOdometryDropCount)
      && state.walkOdometryDropCount >= 0
      ? Math.floor(state.walkOdometryDropCount)
      : countConsecutiveWalkOdometryDrops(initialMessages);
    const initialStalls = typeof state.consecutiveLocomotionStalls === 'number'
      && Number.isFinite(state.consecutiveLocomotionStalls)
      && state.consecutiveLocomotionStalls >= 0
      ? Math.floor(state.consecutiveLocomotionStalls)
      : countConsecutiveLocomotionStalls(initialMessages);

    const activeTaskOut = await executePendingActiveTaskItems({
      state,
      collector,
      resultsByCallId,
      priorStepFrameId,
      lastMotionCompletedAt: state.lastMotionCompletedAt ?? null,
      stepProducedReferentFrameId: null,
      loopInspectedTrackIds,
      loopObstructedSectors,
      observedFramesById,
      walkOdometryDropCount: initialWalkDrops,
      consecutiveLocomotionStalls: initialStalls,
      latestBridgeRecord: null,
      context,
    });

    collector.drainPostChildEvents();
    collector.dispatchStopIfParkedDuringMotion(resultsByCallId);

    const remainingOut = await resolveRemainingPendingItemReceipts({
      state,
      collector,
      ttsBinding,
      resultsByCallId,
      priorStepFrameId,
      lastMotionCompletedAt: activeTaskOut.lastMotionCompletedAt,
      stepProducedReferentFrameId: activeTaskOut.stepProducedReferentFrameId,
      loopInspectedTrackIds,
      loopObstructedSectors,
      observedFramesById,
      consecutiveLocomotionStalls: activeTaskOut.consecutiveLocomotionStalls,
      latestBridgeRecord: activeTaskOut.latestBridgeRecord,
      context,
    });

    const additiveSteering = collector.steeringNotices.filter(s => !s.replaceGoal);
    const goalReplacingSteering = collector.steeringNotices.filter(s => s.replaceGoal);

    const appended = await appendStepToolResultMessages({
      state,
      messages: initialMessages,
      callHistory,
      resultsByCallId,
      lastFrameId: collector.getLastFrameId(),
      lastMotionCompletedAt: remainingOut.lastMotionCompletedAt,
      additiveSteering,
      subconsciousSteerNotices: collector.subconsciousSteerNotices,
      liveBodyEventNotices: collector.liveBodyEventNotices,
    });

    return finalizeEmbodiedWaitStep({
      state,
      collector,
      resultsByCallId,
      messages: appended.messages,
      callHistory,
      goalReplacingSteering,
      resumedObjective,
      priorReferentFrameId: state.pendingVisualReferentFrameId ?? null,
      stepProducedReferentFrameId: remainingOut.stepProducedReferentFrameId,
      lastMotionCompletedAt: remainingOut.lastMotionCompletedAt,
      observedFramesById,
      loopInspectedTrackIds,
      loopObstructedSectors,
      walkOdometryDropCount: activeTaskOut.walkOdometryDropCount,
      consecutiveLocomotionStalls: remainingOut.consecutiveLocomotionStalls,
      latestBridgeRecord: remainingOut.latestBridgeRecord,
      attachedNewImage: appended.attachedNewImage,
      terminal: state.terminal,
      context,
    });
  },
});
