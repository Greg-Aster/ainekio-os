import { defineNode } from '../types.js';
import {
  getLatestEnvironmentObservation,
  getEnvironmentPerception,
} from '../../environment-interface/store.js';
import {
  compactPerceptionObject,
  compactSpatialCuriosity,
  emitConversationLoopActivity,
  evictCompletedGoalImages,
  perceptionFrameId,
  type EmbodiedTerminalObjective,
  type EmbodiedToolDispatchState,
  type EmbodiedToolLoopState,
  type PendingToolDispatchItem,
} from '../../environment-interface/tool-loop.js';
import {
  normalizeEnvironmentPerception,
  type EnvironmentPerception,
} from '../../environment-interface/perception.js';
import {
  environmentActionHasEnded,
  type EnvironmentFeedback,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import { summarizeDepthSpatialClearance, type ActiveTaskState } from '../../environment-interface/active-task.js';
import { loadGraphForMode } from '../../graph-streaming.js';
import { requireGraphNodeOutput } from '../../graph-runtime.js';
import { resolveModel, resolveModelForCognitiveMode, type ModelRole } from '../../model-resolver.js';
import { getLoadedLlamaCppContextSize } from '../../providers/llama-cpp.js';
import type { ProviderContentPart, ProviderMessage } from '../../providers/types.js';
import type { ExecutionEvent, ExecutionObjective } from '../../durable-execution/types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

interface SteeringNotice {
  speaker: string;
  text: string;
  timestamp: string;
  replaceGoal: boolean;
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
): { delta: Record<string, unknown>; feedback?: EnvironmentFeedback; observation?: EnvironmentObservation; motionCompletedAt: string } {
  const obs = state.observation ?? (sessionId ? getLatestEnvironmentObservation(sessionId) ?? undefined : undefined);
  const obsState = isRecord(obs?.state) ? obs.state : {};
  const curiosity = compactSpatialCuriosity(obsState.spatialCuriosity);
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
  const selectedRobot = typeof body.robotId === 'string' && isRecord(robots[body.robotId]) ? robots[body.robotId] as Record<string, unknown> : null;
  const robotStatus = isRecord(selectedRobot?.status) ? selectedRobot.status : null;
  const batteryV = typeof robotStatus?.vbat === 'number' ? robotStatus.vbat : undefined;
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
    : (perception?.objects ?? []).slice(0, 8).map(compactPerceptionObject);

  const status = state.failure || state.identificationError
    ? (state.failure?.type || 'failed')
    : (feedback?.type || (state.done ? 'completed' : 'incomplete'));

  const delta: Record<string, unknown> = {
    status,
    action_id: state.completedActionId ?? state.motionId ?? feedback?.actionId ?? null,
    ...(yawDelta !== undefined ? { yaw_delta_deg: yawDelta } : {}),
    ...(distanceM !== undefined ? { distance_m: distanceM } : {}),
    ...(clearanceM !== undefined ? { clearance_m: clearanceM } : {}),
    ...(typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    ...(stallMask !== undefined ? { stall_mask: stallMask } : {}),
    ...(batteryV !== undefined ? { battery_v: batteryV } : {}),
    ...(perception ? { visible_hits: visibleHits } : {}),
    ...(perception?.observedAt ? { perception_observed_at: perception.observedAt, perception_fresh_after_motion: perceptionFreshAfterMotion } : {}),
    ...(curiosity ? { curiosity } : {}),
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
): Record<string, unknown> {
  const latestObs = sessionId ? getLatestEnvironmentObservation(sessionId) : null;
  let inlinePerception: EnvironmentPerception | null = null;
  let depthClearanceM: number | undefined;
  const visionOps: unknown[] = [];
  for (const res of workResults) {
    if (isRecord(res.vision)) {
      if (isRecord(res.vision.perception)) {
        try {
          inlinePerception = normalizeEnvironmentPerception(res.vision.perception);
        } catch {
          // Keep null if invalid.
        }
      }
      const { perception: _omitInlinePerception, ...restVision } = res.vision;
      visionOps.push(restVision);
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
  const perception = inlinePerception ?? (sessionId ? getEnvironmentPerception(sessionId) : null);
  const obsState = isRecord(latestObs?.state) ? latestObs.state : {};
  const curiosity = compactSpatialCuriosity(obsState.spatialCuriosity);
  const measurement = isRecord(obsState.locomotionMeasurement) ? obsState.locomotionMeasurement : null;
  if (depthClearanceM === undefined && isRecord(measurement?.position)) {
    const fallbackClearance = summarizeDepthSpatialClearance(measurement.position as any);
    if (fallbackClearance) {
      depthClearanceM = Number(fallbackClearance.centerMetres.toFixed(2));
    } else if (isRecord(measurement.position.depthSpatial) && typeof measurement.position.depthSpatial.centerMetres === 'number') {
      depthClearanceM = Number(measurement.position.depthSpatial.centerMetres.toFixed(2));
    }
  }
  const yaw = isRecord(measurement?.yaw) && typeof measurement.yaw.degrees === 'number'
    ? Math.round(measurement.yaw.degrees)
    : (typeof curiosity?.yaw_deg === 'number' ? curiosity.yaw_deg : undefined);

  const detections = (perception?.objects ?? []).slice(0, 12).map(compactPerceptionObject);

  const frameId = capturedFrame?.id
    ?? (perception ? perceptionFrameId(perception) : (latestObs?.visual?.id ?? latestObs?.visuals?.at(-1)?.id ?? null));
  const failed = feedback && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(feedback.type);
  return {
    status: failed ? feedback.type : 'ok',
    frame_id: frameId,
    ...(perception?.observedAt ? { observed_at: perception.observedAt } : {}),
    ...(yaw !== undefined ? { yaw_deg: yaw } : {}),
    ...(typeof curiosity?.sector === 'number' ? { sector: curiosity.sector } : {}),
    detections,
    ...(curiosity ? { curiosity } : {}),
    ...(depthClearanceM !== undefined ? { depth_clearance_m: depthClearanceM } : {}),
    ...(visionOps.length ? { vision_operations: visionOps } : {}),
    ...(failed && feedback?.message ? { error: feedback.message } : {}),
  };
}

async function queryServingContextWindow(
  role: string | undefined,
  cognitiveMode: string | undefined,
  username: string | undefined,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const resolvedRole = (role || 'persona') as ModelRole;
    const resolved = cognitiveMode
      ? resolveModelForCognitiveMode(cognitiveMode as any, resolvedRole, username)
      : resolveModel(resolvedRole, undefined, username);
    if (resolved.provider !== 'llama-cpp') {
      return typeof resolved.options?.contextWindow === 'number' ? resolved.options.contextWindow : null;
    }
    const endpoint = typeof resolved.options?.endpoint === 'string' ? resolved.options.endpoint : 'http://127.0.0.1:8080';
    return await getLoadedLlamaCppContextSize(endpoint, resolved.model, signal);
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
    { name: 'hasMoreSteps', type: 'boolean', description: 'True while the native tool loop should continue to another model turn.' },
    { name: 'done', type: 'boolean', description: 'True when the loop has reached a terminal outcome.' },
    { name: 'hasFinalReply', type: 'boolean', description: 'True when done and a non-empty user-visible final reply should be delivered.' },
    { name: 'finalReply', type: 'string', description: 'Final assistant reply text for conversation delivery and Robot Status.' },
    { name: 'deliveryContext', type: 'object', description: 'Explicit context passed to the environment-conversation delivery child workflow.' },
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
    const state = structuredClone(inputs.dispatchState) as EmbodiedToolDispatchState;
    const execution = context.graphExecution;
    const messages: ProviderMessage[] = Array.isArray(state.messages) ? state.messages : [];
    const callHistory = state.callHistory ?? {};
    let lastFrameId = state.lastFrameId ?? null;
    let latestObservation: EnvironmentObservation | null = state.sessionId
      ? getLatestEnvironmentObservation(state.sessionId) ?? null
      : null;
    let latestFeedback: EnvironmentFeedback | null = null;
    let latestBridgeRecord: Record<string, unknown> | null = null;
    let terminal: EmbodiedTerminalObjective | null = state.terminal;

    // 1. Seamless escalation from 1-shot specialist ({ delegatePlanning: true }) -> reasoning-model loop
    if (state.escalateToLoop) {
      const nextLoopState: EmbodiedToolLoopState = {
        messages,
        callHistory,
        lastFrameId,
        stepCount: 0,
        sessionId: state.sessionId,
        origin: state.origin,
        instruction: state.instruction,
        supportsImages: state.supportsImages,
        responseMetadata: state.responseMetadata,
        userMessageEntry: state.userMessageEntry,
        modelRole: state.modelRole,
        enableThinking: true,
        spokenConversationParts: state.spokenConversationParts ?? [],
      };
      return {
        messages,
        loopState: nextLoopState,
        enableThinking: true,
        hasMoreSteps: true,
        done: false,
        hasFinalReply: false,
        finalReply: '',
        deliveryContext: null,
        taskDecision: null,
        observation: latestObservation,
        bridgeRecord: null,
        terminalFeedback: null,
        autonomySummary: '',
        telemetry: { stepCount: 0, escalatedFromOneShot: true },
      };
    }

    // 2. Collect results for all pending tool items
    const steeringNotices: SteeringNotice[] = [];
    let cancelledByUser = false;

    const resultsByCallId = new Map<string, {
      delta: Record<string, unknown>;
      imageFrame?: EnvironmentVisualFrame | null;
      status: string;
    }>();

    // Index pending durable waits (actionIds & work effectIds)
    const pendingActionIds = new Set<string>();
    const pendingCaptureActionIds = new Set<string>();
    const pendingEffectIds = new Set<string>();
    const capturedFramesByActionId = new Map<string, EnvironmentVisualFrame>();
    const feedbackByActionId = new Map<string, EnvironmentFeedback>();
    const workResultByEffectId = new Map<string, Record<string, unknown>>();

    const delivery = isRecord(inputs.ttsDelivery) ? inputs.ttsDelivery : null;
    const ttsRoute = typeof delivery?.route === 'string' ? delivery.route : 'local';
    const ttsAccepted = typeof delivery?.accepted === 'boolean'
      ? delivery.accepted
      : (typeof inputs.ttsQueued === 'boolean' ? inputs.ttsQueued : true);
    const ttsDeliveryId = (typeof inputs.ttsItemId === 'string' && inputs.ttsItemId)
      || (typeof delivery?.deliveryId === 'string' ? delivery.deliveryId : '');
    const ttsReason = typeof delivery?.reason === 'string' && delivery.reason ? delivery.reason : undefined;

    const hasQueuedConversationSpeech = state.pendingItems.some(
      p => p.kind === 'speak_aloud' && p.immediateResult?.queued === true && p.immediateResult?.mode !== 'inner',
    );
    const isSoloSpeechTurn = state.terminal === null
      && hasQueuedConversationSpeech
      && state.pendingItems.every(p => p.toolName === 'speak_aloud');
    const awaitSoloRobotSpeech = Boolean(
      execution
      && isSoloSpeechTurn
      && ttsRoute === 'robot'
      && ttsAccepted
      && ttsDeliveryId,
    );
    const speechActionIds = new Set<string>();
    if (awaitSoloRobotSpeech) {
      pendingEffectIds.add(ttsDeliveryId);
    }

    for (const item of state.pendingItems) {
      if (item.kind === 'environment_action' && item.actionId) {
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
      if (event.kind === 'work_result' && typeof payload.effectId === 'string') {
        const effId = payload.effectId;
        if (pendingEffectIds.has(effId)) {
          pendingEffectIds.delete(effId);
          const workRes = isRecord(payload.result) ? payload.result : { state: 'completed' };
          workResultByEffectId.set(effId, workRes);
          if (workRes.state === 'completed' && isRecord(workRes.result) && isRecord(workRes.result.visual)) {
            const vis = workRes.result.visual as unknown as EnvironmentVisualFrame;
            if (typeof vis.id === 'string' && validEnvironmentJpegDataUrl(vis.dataUrl)) {
              execution?.recordFrames([vis]);
              lastFrameId = vis.id;
            }
          }
          if (awaitSoloRobotSpeech && effId === ttsDeliveryId && workRes.state === 'completed') {
            const innerRes = isRecord(workRes.result) ? workRes.result : null;
            const actionIds = Array.isArray(innerRes?.actionIds)
              ? innerRes.actionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
              : (typeof innerRes?.actionId === 'string' && innerRes.actionId ? [innerRes.actionId] : []);
            for (const actId of actionIds) {
              speechActionIds.add(actId);
              const existingFb = feedbackByActionId.get(actId);
              if (existingFb) {
                latestFeedback = existingFb;
              } else {
                pendingActionIds.add(actId);
              }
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
          const frame = [obs.visual, ...(obs.visuals ?? [])].find(f =>
            f && (!f.metadata?.actionId || f.metadata.actionId === event.actionId),
          );
          if (frame) {
            capturedFramesByActionId.set(event.actionId, frame);
            execution?.recordFrames([frame]);
            lastFrameId = frame.id;
            pendingCaptureActionIds.delete(event.actionId);
          }
        }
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
          } else if (awaitSoloRobotSpeech) {
            feedbackByActionId.set(event.actionId, fb);
          }
        }
      }
    };

    // First check any already-recorded events (for replay safety!)
    if (execution && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0)) {
      for (const existing of execution.events()) {
        consumeEvent(existing);
      }
      while (
        !cancelledByUser
        && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0)
      ) {
        const event = execution.waitForEvent('embodied_tool_result');
        consumeEvent(event);
      }
    }

    let lastMotionCompletedAt: string | null = state.lastMotionCompletedAt ?? null;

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
      if (!execution) {
        resultsByCallId.set(item.toolCallId, {
          delta: { status: 'failed', error: 'Durable execution runtime required for locomotion' },
          status: 'failed',
        });
        continue;
      }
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
      const summary = summarizeActiveTaskDelta(
        activeState,
        item.sessionId || state.sessionId,
        typeof item.args.mode === 'string' ? item.args.mode : undefined,
      );
      lastMotionCompletedAt = summary.motionCompletedAt;
      if (summary.observation) latestObservation = summary.observation;
      if (summary.feedback) latestFeedback = summary.feedback;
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

    // Drain any remaining queued user_steering / user_cancelled events without blocking!
    if (execution) {
      while (execution.pendingEvents().length > 0) {
        const event = execution.waitForEvent('pending_steering');
        consumeEvent(event);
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
        if (ttsRoute === 'robot') {
          if (!ttsAccepted) {
            const delta: Record<string, unknown> = {
              queued: false,
              route: 'robot',
              delivery_id: ttsDeliveryId,
              status: 'rejected',
              ...(ttsReason ? { reason: ttsReason } : {}),
            };
            resultsByCallId.set(item.toolCallId, { delta, status: 'rejected' });
            continue;
          }
          if (awaitSoloRobotSpeech) {
            if (cancelledByUser) {
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: 'cancelled',
                reason: 'Cancelled by user',
              };
              resultsByCallId.set(item.toolCallId, { delta, status: 'cancelled' });
              continue;
            }
            const workReceipt = workResultByEffectId.get(ttsDeliveryId);
            if (workReceipt && workReceipt.state !== 'completed') {
              const failStatus = typeof workReceipt.state === 'string' ? workReceipt.state : 'failed';
              const errMsg = workReceipt.error ? String(workReceipt.error) : undefined;
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: failStatus,
                ...(errMsg ? { error: errMsg } : {}),
              };
              resultsByCallId.set(item.toolCallId, { delta, status: failStatus });
              continue;
            }
            const failedFb = [...speechActionIds]
              .map(id => feedbackByActionId.get(id))
              .find(fb => fb && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(fb.type));
            if (failedFb) {
              const delta: Record<string, unknown> = {
                queued: true,
                route: 'robot',
                delivery_id: ttsDeliveryId,
                status: failedFb.type,
                ...(failedFb.message ? { error: failedFb.message } : {}),
              };
              resultsByCallId.set(item.toolCallId, { delta, status: failedFb.type });
              continue;
            }
            const delta: Record<string, unknown> = {
              queued: true,
              route: 'robot',
              delivery_id: ttsDeliveryId,
              status: 'playback_completed',
            };
            resultsByCallId.set(item.toolCallId, { delta, status: 'playback_completed' });
            continue;
          }
          const delta: Record<string, unknown> = {
            queued: true,
            route: 'robot',
            delivery_id: ttsDeliveryId,
            status: 'admitted_to_robot_speaker',
          };
          resultsByCallId.set(item.toolCallId, { delta, status: 'admitted_to_robot_speaker' });
          continue;
        }
        const delta: Record<string, unknown> = {
          queued: ttsAccepted,
          route: 'local',
          delivery_id: ttsDeliveryId,
          status: ttsAccepted ? 'submitted_to_local_playback' : 'rejected',
          ...(ttsReason ? { reason: ttsReason } : {}),
        };
        resultsByCallId.set(item.toolCallId, { delta, status: String(delta.status) });
        continue;
      }

      if (item.kind === 'immediate' || item.kind === 'terminal' || item.kind === 'background_agent' || item.kind === 'big_brother_tool') {
        const delta = { ...(item.immediateResult ?? { status: 'ok' }) };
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
        for (const eid of [item.effectId, ...(item.extraEffectIds ?? [])]) {
          if (!eid) continue;
          const rec = workResultByEffectId.get(eid);
          if (rec?.state === 'completed' && isRecord(rec.result)) {
            extraResults.push(rec.result);
          }
        }
        const fb = item.actionId ? feedbackByActionId.get(item.actionId) : undefined;
        const frame = (item.actionId ? capturedFramesByActionId.get(item.actionId) : undefined) ?? item.immediateFrame ?? null;
        if (frame?.id) {
          lastFrameId = frame.id;
        }
        const delta = summarizeSenseDelta(item.sessionId || state.sessionId, frame, extraResults, fb);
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
        const status = fb?.type ?? 'completed';
        if (item.requestedAction && ['requestMotion', 'look', 'move'].includes(String(item.requestedAction.type))) {
          lastMotionCompletedAt = fb?.timestamp ?? new Date().toISOString();
        }
        const fbData = isRecord(fb?.data) ? fb.data : {};
        const delta: Record<string, unknown> = {
          status,
          action_id: item.actionId ?? '',
          applied: status === 'completed',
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
    if (!state.oneShotMode && state.pendingItems.length > 0) {
      const lastToolIdx = state.pendingItems.length - 1;
      for (let i = 0; i < state.pendingItems.length; i += 1) {
        const item = state.pendingItems[i]!;
        const resolved = resultsByCallId.get(item.toolCallId) ?? { delta: { status: 'ok' }, status: 'ok' };
        const enrichedDelta: Record<string, unknown> = {
          ...resolved.delta,
          // Factual duplicate-call annotation ONLY (no Gate-3 3-strike breaker!)
          ...(item.duplicateMeta ? item.duplicateMeta : {}),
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
        };

        // Update factual duplicate history
        callHistory[item.canonicalKey] = {
          callId: item.toolCallId,
          status: resolved.status,
          frameId: typeof enrichedDelta.frame_id === 'string' ? enrichedDelta.frame_id : lastFrameId,
        };

        const frame = resolved.imageFrame;
        const canAttachJpeg = Boolean(
          state.supportsImages && frame?.dataUrl && validEnvironmentJpegDataUrl(frame.dataUrl),
        );
        if (canAttachJpeg) attachedNewImage = true;
        const content: string | ProviderContentPart[] = canAttachJpeg
          ? [
              { type: 'text', text: JSON.stringify(enrichedDelta) },
              { type: 'image_url', image_url: { url: frame!.dataUrl! } },
            ]
          : JSON.stringify(enrichedDelta);

        messages.push({
          role: 'tool',
          tool_call_id: item.toolCallId,
          content,
        });
      }
    }

    // Handle goal-replacing interruption: evict old raw base64 images & append new role:"user" turn!
    let nextMessages = messages;
    if (goalReplacingSteering.length > 0 && !cancelledByUser) {
      nextMessages = evictCompletedGoalImages(messages);
      const combined = goalReplacingSteering.map(s => s.text).join('\n');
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

    if (cancelledByUser) {
      terminal = {
        status: 'cancelled',
        summary: 'Execution cancelled by user.',
      };
    }

    // 5. Honest prompt_tokens / n_ctx telemetry (ZERO silent compaction or dropping!)
    const promptTokens = state.timings
      ? (state.timings.cacheN ?? 0) + (state.timings.promptN ?? 0)
      : null;
    const nCtx = state.timings
      ? await queryServingContextWindow(state.modelRole, context.cognitiveMode, context.username, context.abortSignal)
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
    const nextEnableThinking = Boolean(state.enableThinking);
    const inReplyTo = state.userMessageEntry?.role === 'user' && isRecord(state.userMessageEntry.meta)
      ? state.userMessageEntry.meta.idempotencyKey
      : undefined;
    const isTerminal = Boolean(terminal) || state.oneShotMode;
    if (!isTerminal) {
      const stepSpeechText = (state.stepSpeechText ?? '').trim();
      const stepDeliveryKey = state.stepDeliveryKey
        || (stepSpeechText && execution ? `${execution.executionId}:step:${state.stepCount}:assistant` : undefined);
      const hasMidLoopReply = stepSpeechText.length > 0;
      const midLoopDeliveryContext = hasMidLoopReply
        ? {
            environmentConversationResponse: stepSpeechText,
            environmentConversationMetadata: {
              ...state.responseMetadata,
              ...(inReplyTo ? { inReplyTo } : {}),
              ...(stepDeliveryKey ? { idempotencyKey: stepDeliveryKey } : {}),
              origin: state.origin,
              loopStep: state.stepCount,
              progressUpdate: true,
            },
            environmentConversationSpeak: false,
          }
        : null;
      const nextDeliveredCount = hasMidLoopReply
        ? (state.spokenConversationParts ?? []).length
        : (state.deliveredConversationCount ?? 0);
      const nextLoopState: EmbodiedToolLoopState = {
        messages: nextMessages,
        callHistory,
        lastFrameId,
        stepCount: state.stepCount,
        sessionId: state.sessionId,
        origin: state.origin,
        instruction: state.instruction,
        supportsImages: state.supportsImages,
        responseMetadata: state.responseMetadata,
        userMessageEntry: state.userMessageEntry,
        modelRole: state.modelRole,
        enableThinking: nextEnableThinking,
        spokenConversationParts: state.spokenConversationParts ?? [],
        deliveredConversationCount: nextDeliveredCount,
        lastMotionCompletedAt,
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
        hasMoreSteps: true,
        done: false,
        hasFinalReply: hasMidLoopReply,
        finalReply: stepSpeechText,
        deliveryContext: midLoopDeliveryContext,
        taskDecision: null,
        observation: latestObservation,
        bridgeRecord: latestBridgeRecord,
        terminalFeedback: latestFeedback,
        autonomySummary: '',
        telemetry,
      };
    }

    // 7. Sole authoritative task-lifecycle terminator: commit terminal ExecutionObjective to ExecutionStore!
    if (
      state.oneShotMode
      && latestFeedback
      && ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(latestFeedback.type)
    ) {
      terminal = {
        ...(terminal ?? { summary: latestFeedback.message || `Action ${latestFeedback.type}` }),
        status: latestFeedback.type === 'cancelled' ? 'cancelled' : 'failed',
        summary: latestFeedback.message || `Action ${latestFeedback.type}`,
      };
    }
    const effectiveTerminal: EmbodiedTerminalObjective = terminal ?? {
      status: 'completed',
      summary: 'Completed.',
    };
    const explicitFinal = (effectiveTerminal.speak_final ?? '').trim();
    const allSpokenParts = state.spokenConversationParts ?? [];
    const accumulatedSpoken = allSpokenParts.join(' ').trim();
    const finalReply = accumulatedSpoken || explicitFinal;
    const alreadyDelivered = state.deliveredConversationCount ?? 0;
    const undeliveredParts = allSpokenParts.slice(alreadyDelivered);
    const undeliveredReply = undeliveredParts.join(' ').trim()
      || (alreadyDelivered === 0 ? explicitFinal : '');
    const terminalDeliveryKey = alreadyDelivered > 0
      ? (state.stepDeliveryKey || (execution ? `${execution.executionId}:step:${state.stepCount}:assistant` : undefined))
      : undefined;
    const mappedOutcome =
      effectiveTerminal.status === 'completed' ? 'complete'
        : effectiveTerminal.status === 'parked' ? 'wait'
          : effectiveTerminal.status === 'await_user' ? 'request_user'
            : effectiveTerminal.status === 'cancelled' ? 'cancel'
              : 'failed';
    const objectiveComplete = effectiveTerminal.status === 'completed';

    const taskDecision: Record<string, unknown> = {
      objective: state.oneShotTaskDecision?.objective || state.instruction || effectiveTerminal.summary,
      completionCriteria: state.oneShotTaskDecision?.completionCriteria || effectiveTerminal.summary,
      outcome: mappedOutcome,
      reason: effectiveTerminal.summary,
      objectiveComplete,
      ...(effectiveTerminal.evidence_frame_id ? { completionEvidence: effectiveTerminal.evidence_frame_id } : {}),
      ...(effectiveTerminal.next_hint ? { nextInstruction: effectiveTerminal.next_hint } : {}),
    };

    const previousTask = execution?.task() ?? null;
    const hasActionOrGoal = Boolean(
      previousTask
      || state.oneShotMode
      || state.stepCount > 1
      || state.pendingItems.length > 0
      || effectiveTerminal.status !== 'completed',
    );

    if (execution && hasActionOrGoal) {
      const previous = previousTask;
      const now = new Date().toISOString();
      const nextTask: ExecutionObjective = {
        ...(previous ?? {}),
        objectiveId: previous?.objectiveId ?? execution.occurrenceId,
        executionId: execution.executionId,
        objective: previous?.desireId ? previous.objective : String(taskDecision.objective),
        completionCriteria: previous?.desireId ? previous.completionCriteria : String(taskDecision.completionCriteria),
        instruction: previous?.instruction ?? (state.instruction || String(taskDecision.objective)),
        source: previous?.source ?? (state.origin === 'human' ? 'user' : 'autonomy'),
        decision: {
          outcome: mappedOutcome,
          reason: effectiveTerminal.summary,
          objectiveComplete,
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
    }

    const deliveryMetadata = {
      ...state.responseMetadata,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(terminalDeliveryKey ? { idempotencyKey: terminalDeliveryKey } : {}),
      origin: state.origin,
      objectiveStatus: effectiveTerminal.status,
    };

    const hasFinalReply = undeliveredReply.length > 0;
    const deliveryContext = hasFinalReply
      ? {
          environmentConversationResponse: undeliveredReply,
          environmentConversationMetadata: deliveryMetadata,
          environmentConversationSpeak: false,
        }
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
      hasMoreSteps: false,
      done: true,
      hasFinalReply,
      finalReply,
      deliveryContext,
      taskDecision: hasActionOrGoal ? taskDecision : null,
      observation: latestObservation,
      bridgeRecord: latestBridgeRecord,
      terminalFeedback: latestFeedback,
      autonomySummary,
      telemetry,
    };
  },
});
