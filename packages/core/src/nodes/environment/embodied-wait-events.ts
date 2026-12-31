import { randomUUID } from 'node:crypto';
import { prepareEnvironmentCommand } from '../../environment-interface/store.js';
import {
  collectSurfacedBodyEventIds,
  extractLiveBodyEvent,
  type LiveBodyEventNotice,
} from '../../environment-interface/body-events.js';
import {
  environmentActionHasEnded,
  type EnvironmentFeedback,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import { getSpeechOutputSettings, robotSpeechDeliveryProgress } from '../../tts/robot-speech.js';
import type { ExecutionEvent } from '../../durable-execution/types.js';
import type { ProviderMessage } from '../../providers/types.js';
import type { NodeExecutionContext } from '../types.js';
import type { EmbodiedDispatchStateWithObstructions } from './embodied-loop-helpers.js';
import { isRecord, type ResolvedPendingCallResult } from './embodied-wait-telemetry.js';

export interface SteeringNotice {
  speaker: string;
  text: string;
  timestamp: string;
  replaceGoal: boolean;
}

export interface SubconsciousMotionModulation {
  speedScale: number;
  glanceBearingDeg: number;
  attentiveYield: boolean;
}

export interface SubconsciousSteerNotice {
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

export interface SubconsciousParkNotice {
  eventId: string;
  reason: string;
  nextHint?: string;
  interruptedBy?: string;
  timestamp: string;
}

export interface ResumedObjectiveRef {
  objectiveId: string;
  objective?: string;
  completionCriteria?: string;
  nextHint?: string;
}

export function extractResumedObjective(context: Record<string, unknown>): ResumedObjectiveRef | null {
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

export interface TtsDeliveryBinding {
  ttsRoute: string;
  ttsAccepted: boolean;
  ttsDeliveryId: string;
  ttsReason?: string;
  beatDeliveriesByUtteranceId: Map<string, { deliveryId: string; accepted: boolean; reason?: string }>;
}

export function parseTtsDeliveryInputs(inputs: Record<string, any>): TtsDeliveryBinding {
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
        deliveryId: typeof bd.deliveryId === 'string' ? bd.deliveryId : '',
        accepted: bd.accepted === true,
        ...(typeof bd.reason === 'string' && bd.reason ? { reason: bd.reason } : {}),
      });
    }
  }
  return { ttsRoute, ttsAccepted, ttsDeliveryId, ttsReason, beatDeliveriesByUtteranceId };
}

const TERMINAL_SPEECH_STATUSES = new Set([
  'completed', 'failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown', 'submitted_to_local_playback',
]);

export function createReceiptCollector(params: {
  state: EmbodiedDispatchStateWithObstructions;
  messages: readonly ProviderMessage[];
  ttsBinding: TtsDeliveryBinding;
  initialLastFrameId: string | null;
  initialLatestObservation: EnvironmentObservation | null;
  context: NodeExecutionContext;
}) {
  const { state, messages, ttsBinding, context } = params;
  const execution = context.graphExecution;
  const seenSubconsciousEventIds = new Set<string>(collectSurfacedSubconsciousEventIds(messages));
  const seenBodyEventIds = new Set<string>(collectSurfacedBodyEventIds(messages));
  const steeringNotices: SteeringNotice[] = [];
  const subconsciousSteerNotices: SubconsciousSteerNotice[] = [];
  const liveBodyEventNotices: LiveBodyEventNotice[] = [];
  let parkedBySubconscious: SubconsciousParkNotice | null = null;
  let cancelledByUser = false;
  let lastFrameId = params.initialLastFrameId;
  let latestObservation = params.initialLatestObservation;
  let latestFeedback: EnvironmentFeedback | null = null;

  const pendingActionIds = new Set<string>();
  const pendingCaptureActionIds = new Set<string>();
  const missingCaptureFrameActionIds = new Set<string>();
  const pendingEffectIds = new Set<string>();
  const capturedFramesByActionId = new Map<string, EnvironmentVisualFrame>();
  const feedbackByActionId = new Map<string, EnvironmentFeedback>();
  const workResultByEffectId = new Map<string, Record<string, unknown>>();
  const workReceiptAtByEffectId = new Map<string, number>();

  for (const item of state.pendingItems) {
    if (item.kind === 'environment_action' && item.actionId && !item.nonBlocking) {
      pendingActionIds.add(item.actionId);
    } else if (item.kind === 'capture_photo') {
      if (item.actionId) {
        pendingActionIds.add(item.actionId);
        pendingCaptureActionIds.add(item.actionId);
      }
      for (const eid of item.extraEffectIds ?? []) pendingEffectIds.add(eid);
    } else if ((item.kind === 'visual_read' || item.kind === 'memory_search') && item.effectId) {
      pendingEffectIds.add(item.effectId);
      for (const eid of item.extraEffectIds ?? []) pendingEffectIds.add(eid);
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
        workReceiptAtByEffectId.set(
          effId,
          typeof event.createdAt === 'number' && Number.isFinite(event.createdAt) && event.createdAt > 0
            ? event.createdAt
            : Date.now(),
        );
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
      if (obs) latestObservation = obs;
      const frame = obs
        ? [obs.visual, ...(obs.visuals ?? [])].find(f => f && (!f.metadata?.actionId || f.metadata.actionId === event.actionId))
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
      if (fb && environmentActionHasEnded(fb) && pendingActionIds.has(event.actionId)) {
        feedbackByActionId.set(event.actionId, fb);
        latestFeedback = fb;
        pendingActionIds.delete(event.actionId);
        if (['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(fb.type)) {
          pendingCaptureActionIds.delete(event.actionId);
        }
      }
    }
  };

  const isSoloConversationSpeechStep = !state.terminal && state.pendingItems.length > 0
    && state.pendingItems.every(it => it.kind === 'speak_aloud' && it.args.mode !== 'inner' && it.immediateResult?.queued === true);
  const soloRobotSpeechDeliveryIds: string[] = isSoloConversationSpeechStep && ttsBinding.ttsRoute === 'robot' && ttsBinding.ttsAccepted
    ? (ttsBinding.beatDeliveriesByUtteranceId.size > 0
        ? [...ttsBinding.beatDeliveriesByUtteranceId.values()].filter(bd => bd.accepted && Boolean(bd.deliveryId)).map(bd => bd.deliveryId)
        : (ttsBinding.ttsDeliveryId ? [ttsBinding.ttsDeliveryId] : []))
    : [];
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

  if (execution && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0 || hasPendingSoloRobotSpeech())) {
    for (const existing of execution.events()) consumeEvent(existing);
    while (!cancelledByUser && !parkedBySubconscious && (pendingActionIds.size > 0 || pendingCaptureActionIds.size > 0 || pendingEffectIds.size > 0 || hasPendingSoloRobotSpeech())) {
      consumeEvent(execution.waitForEvent('embodied_tool_result'));
    }
  }

  return {
    steeringNotices,
    subconsciousSteerNotices,
    liveBodyEventNotices,
    pendingActionIds,
    missingCaptureFrameActionIds,
    capturedFramesByActionId,
    feedbackByActionId,
    workResultByEffectId,
    workReceiptAtByEffectId,
    getCancelledByUser: () => cancelledByUser,
    getSubconsciousPark: () => parkedBySubconscious,
    getLastFrameId: () => lastFrameId,
    setLastFrameId: (id: string | null) => { lastFrameId = id; },
    getLatestObservation: () => latestObservation,
    setLatestObservation: (obs: EnvironmentObservation | null) => { latestObservation = obs; },
    getLatestFeedback: () => latestFeedback,
    setLatestFeedback: (fb: EnvironmentFeedback | null) => { latestFeedback = fb; },
    drainPostChildEvents() {
      if (!execution) return;
      while (execution.pendingEvents().length > 0) {
        consumeEvent(execution.waitForEvent('pending_steering'));
      }
      for (const existing of execution.events()) {
        if (existing.kind === 'subconscious_steer' || existing.kind === 'subconscious_park' || existing.kind === 'body_event') {
          consumeEvent(existing);
        }
      }
    },
    dispatchStopIfParkedDuringMotion(resultsByCallId: ReadonlyMap<string, ResolvedPendingCallResult>) {
      if (!execution || !parkedBySubconscious || cancelledByUser) return;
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
      if (!inFlightMotionSession) return;
      try {
        const preparedStop = prepareEnvironmentCommand(
          { id: randomUUID(), type: 'stop', sessionId: inFlightMotionSession },
          {
            allowedActions: ['stop'],
            sessionId: inFlightMotionSession,
            username: context.username,
            source: 'autonomy',
            correlationId: execution.executionId,
            originatingInstruction: parkedBySubconscious.reason,
          },
        );
        execution.dispatch({
          kind: 'coordinator_work',
          payload: { ...preparedStop, executionScope: 'independent' },
        });
      } catch {
        // Session may be disconnected or absent in isolated unit tests.
      }
    },
  };
}

export type ReceiptCollector = ReturnType<typeof createReceiptCollector>;
