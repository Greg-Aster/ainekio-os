import {
  evictSupersededStepImages,
  wrapSignedYawDeg,
  type RetainedObservationEvidence,
  type ToolCallHistoryEntry,
} from '../../environment-interface/tool-loop.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import { projectVlmJpegDataUrl } from '../../environment-interface/vlm-image.js';
import type { LiveBodyEventNotice } from '../../environment-interface/body-events.js';
import { robotSpeechDeliveryProgress } from '../../tts/robot-speech.js';
import type { ProviderContentPart, ProviderMessage } from '../../providers/types.js';
import type { NodeExecutionContext } from '../types.js';
import type { EmbodiedDispatchStateWithObstructions } from './embodied-loop-helpers.js';
import {
  countTrailingInPlaceTurns,
  hasLiveImageInMessages,
  isRecord,
  type ResolvedPendingCallResult,
} from './embodied-wait-telemetry.js';
import type {
  ReceiptCollector,
  SteeringNotice,
  SubconsciousSteerNotice,
  TtsDeliveryBinding,
} from './embodied-wait-events.js';
import { resolveVisualReadOrCaptureItem } from './embodied-wait-sense.js';

export async function resolveRemainingPendingItemReceipts(params: {
  state: EmbodiedDispatchStateWithObstructions;
  collector: ReceiptCollector;
  ttsBinding: TtsDeliveryBinding;
  resultsByCallId: Map<string, ResolvedPendingCallResult>;
  priorStepFrameId: string | null;
  lastMotionCompletedAt: string | null;
  stepProducedReferentFrameId: string | null;
  loopInspectedTrackIds: Set<string>;
  loopObstructedSectors: ReadonlySet<number>;
  observedFramesById: Record<string, RetainedObservationEvidence>;
  consecutiveLocomotionStalls: number;
  latestBridgeRecord: Record<string, unknown> | null;
  context: NodeExecutionContext;
}): Promise<{
  lastMotionCompletedAt: string | null;
  stepProducedReferentFrameId: string | null;
  consecutiveLocomotionStalls: number;
  latestBridgeRecord: Record<string, unknown> | null;
}> {
  const {
    state, collector, ttsBinding, resultsByCallId, priorStepFrameId,
    loopInspectedTrackIds, loopObstructedSectors, observedFramesById, context,
  } = params;
  let {
    lastMotionCompletedAt, stepProducedReferentFrameId,
    consecutiveLocomotionStalls, latestBridgeRecord,
  } = params;
  const execution = context.graphExecution;

  for (const item of state.pendingItems) {
    if (resultsByCallId.has(item.toolCallId)) continue;

    if (item.kind === 'speak_aloud') {
      if (item.immediateResult?.queued === false) {
        resultsByCallId.set(item.toolCallId, {
          delta: {
            queued: false,
            ...(item.immediateResult.deduplicated ? { deduplicated: true } : {}),
            delivery_id: '',
            ...(typeof item.immediateResult.reason === 'string' && item.immediateResult.reason
              ? { reason: item.immediateResult.reason }
              : {}),
          },
          status: 'skipped',
        });
        continue;
      }
      if (item.immediateResult?.mode === 'inner') {
        resultsByCallId.set(item.toolCallId, {
          delta: { queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' },
          status: 'recorded_inner_dialogue',
        });
        continue;
      }
      const matchedBeat = item.utteranceId ? ttsBinding.beatDeliveriesByUtteranceId.get(item.utteranceId) : undefined;
      const itemAccepted = matchedBeat ? matchedBeat.accepted : ttsBinding.ttsAccepted;
      const itemDeliveryId = matchedBeat ? matchedBeat.deliveryId : ttsBinding.ttsDeliveryId;
      const itemReason = matchedBeat?.reason ?? ttsBinding.ttsReason;
      if (ttsBinding.ttsRoute === 'robot') {
        if (!itemAccepted) {
          resultsByCallId.set(item.toolCallId, {
            delta: {
              queued: false, route: 'robot', delivery_id: itemDeliveryId, status: 'rejected',
              ...(itemReason ? { reason: itemReason } : {}),
            },
            status: 'rejected',
          });
          continue;
        }
        const speechProg = execution && itemDeliveryId
          ? robotSpeechDeliveryProgress({ deliveryId: itemDeliveryId, route: 'robot' }, execution.events())
          : null;
        if (speechProg && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(speechProg.status)) {
          resultsByCallId.set(item.toolCallId, {
            delta: {
              queued: true, route: 'robot', delivery_id: itemDeliveryId, status: speechProg.status,
              ...(speechProg.error ? { reason: String(speechProg.error) } : {}),
            },
            status: speechProg.status,
          });
          continue;
        }
        const resolvedSpeechStatus = speechProg?.status === 'completed' ? 'completed' : 'admitted_to_robot_speaker';
        resultsByCallId.set(item.toolCallId, {
          delta: {
            queued: true, route: 'robot', delivery_id: itemDeliveryId, status: resolvedSpeechStatus,
            ...(item.args.mode !== 'inner' ? { already_delivered_to_user: true } : {}),
          },
          status: resolvedSpeechStatus,
        });
        continue;
      }
      const localStatus = itemAccepted ? 'submitted_to_local_playback' : 'rejected';
      resultsByCallId.set(item.toolCallId, {
        delta: {
          queued: itemAccepted, route: 'local', delivery_id: itemDeliveryId, status: localStatus,
          ...(itemAccepted && item.args.mode !== 'inner' ? { already_delivered_to_user: true } : {}),
          ...(itemReason ? { reason: itemReason } : {}),
        },
        status: localStatus,
      });
      continue;
    }

    if (item.kind === 'immediate' || item.kind === 'terminal' || item.kind === 'background_agent' || item.kind === 'big_brother_tool') {
      const delta = { ...(item.immediateResult ?? { status: 'ok' }) };
      if (item.toolName === 'move_body' && delta.status === 'obstacle_blocked') {
        consecutiveLocomotionStalls += 1;
        delta.consecutive_locomotion_stalls = consecutiveLocomotionStalls;
      }
      if (item.immediateFrame?.id) collector.setLastFrameId(item.immediateFrame.id);
      resultsByCallId.set(item.toolCallId, {
        delta,
        imageFrame: item.attachImage && item.immediateFrame ? item.immediateFrame : null,
        status: String(delta.status ?? (delta.admitted ? 'admitted' : 'ok')),
      });
      continue;
    }

    if (item.kind === 'memory_search') {
      const receipt = item.effectId ? collector.workResultByEffectId.get(item.effectId) : undefined;
      if (receipt?.state === 'completed' && Array.isArray(receipt.result)) {
        const memories = receipt.result.slice(0, 5).map((entry: any) => ({
          id: entry?.item?.id ?? entry?.id ?? null,
          type: entry?.item?.memoryType ?? entry?.item?.type ?? 'memory',
          timestamp: entry?.item?.timestamp ?? null,
          text: typeof entry?.item?.text === 'string' ? entry.item.text : String(entry?.content ?? ''),
          ...(typeof entry?.score === 'number' ? { score: Number(entry.score.toFixed(3)) } : {}),
        }));
        resultsByCallId.set(item.toolCallId, { delta: { admitted: true, memories }, status: 'completed' });
      } else {
        resultsByCallId.set(item.toolCallId, {
          delta: { admitted: false, error: receipt?.error ? String(receipt.error) : 'Memory search failed' },
          status: 'failed',
        });
      }
      continue;
    }

    if (item.kind === 'capture_photo' || item.kind === 'visual_read') {
      const out = await resolveVisualReadOrCaptureItem({
        item, state, collector, priorStepFrameId, lastMotionCompletedAt,
        loopInspectedTrackIds, loopObstructedSectors, observedFramesById, context,
      });
      if (out.stepProducedReferentFrameId) stepProducedReferentFrameId = out.stepProducedReferentFrameId;
      if (out.bridgeRecord) latestBridgeRecord = out.bridgeRecord;
      resultsByCallId.set(item.toolCallId, out.result);
      continue;
    }

    if (item.kind === 'environment_action') {
      const fb = item.actionId ? collector.feedbackByActionId.get(item.actionId) : undefined;
      const status = fb?.type ?? (item.nonBlocking ? 'admitted' : 'completed');
      if (!item.nonBlocking && item.requestedAction && ['requestMotion', 'look', 'move'].includes(String(item.requestedAction.type))) {
        lastMotionCompletedAt = fb?.timestamp ?? new Date().toISOString();
      }
      const fbData = isRecord(fb?.data) ? fb.data : {};
      const delta: Record<string, unknown> = {
        status,
        action_id: item.actionId ?? '',
        applied: status === 'completed',
        ...(item.nonBlocking && !fb ? { concurrent_with_speech: true } : {}),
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

  return {
    lastMotionCompletedAt,
    stepProducedReferentFrameId,
    consecutiveLocomotionStalls,
    latestBridgeRecord,
  };
}

export async function appendStepToolResultMessages(params: {
  state: EmbodiedDispatchStateWithObstructions;
  messages: ProviderMessage[];
  callHistory: Record<string, ToolCallHistoryEntry>;
  resultsByCallId: ReadonlyMap<string, ResolvedPendingCallResult>;
  lastFrameId: string | null;
  lastMotionCompletedAt: string | null;
  additiveSteering: readonly SteeringNotice[];
  subconsciousSteerNotices: readonly SubconsciousSteerNotice[];
  liveBodyEventNotices: readonly LiveBodyEventNotice[];
}): Promise<{ messages: ProviderMessage[]; attachedNewImage: boolean }> {
  const {
    state, callHistory, resultsByCallId, lastFrameId, lastMotionCompletedAt,
    additiveSteering, subconsciousSteerNotices, liveBodyEventNotices,
  } = params;
  let { messages } = params;
  let attachedNewImage = false;
  if (state.pendingItems.length === 0) return { messages, attachedNewImage };

  const consecutiveInPlaceTurns = countTrailingInPlaceTurns(messages, state.pendingItems);
  const lastToolIdx = state.pendingItems.length - 1;
  const stepExecutedBodyMotion = state.pendingItems.some(
    p => p.kind === 'active_task'
      || (p.kind === 'environment_action'
        && p.requestedAction
        && ['requestMotion', 'look', 'move'].includes(String(p.requestedAction.type))),
  );

  for (let i = 0; i < state.pendingItems.length; i += 1) {
    const item = state.pendingItems[i]!;
    const resolved = resultsByCallId.get(item.toolCallId) ?? { delta: { status: 'ok' }, status: 'ok' };
    const isMoveOrSense = item.toolName === 'move_body' || item.toolName === 'sense_environment';
    const prevCallEntry = callHistory[item.canonicalKey];
    const currentFrameId = typeof resolved.delta.frame_id === 'string' && resolved.delta.frame_id
      ? resolved.delta.frame_id
      : lastFrameId;
    const currentYawDeg = typeof resolved.delta.yaw_deg === 'number' && Number.isFinite(resolved.delta.yaw_deg)
      ? resolved.delta.yaw_deg
      : null;
    const movedSincePrevCall = Boolean(
      (prevCallEntry && (lastMotionCompletedAt ?? null) !== (prevCallEntry.lastMotionCompletedAt ?? null))
      || (!prevCallEntry && stepExecutedBodyMotion && Boolean(lastMotionCompletedAt))
      || (
        prevCallEntry
        && currentYawDeg !== null
        && typeof prevCallEntry.yawDeg === 'number'
        && Number.isFinite(prevCallEntry.yawDeg)
        && Math.abs(wrapSignedYawDeg(currentYawDeg - prevCallEntry.yawDeg)) >= 3
      )
      || (
        typeof resolved.delta.displacement_m === 'number'
        && Number.isFinite(resolved.delta.displacement_m)
        && Math.abs(resolved.delta.displacement_m) >= 0.03
      ),
    );
    const effectiveDuplicateMeta = item.duplicateMeta
      ? {
          ...item.duplicateMeta,
          unchanged_since_frame_id:
            !movedSincePrevCall && prevCallEntry?.frameId && currentFrameId && prevCallEntry.frameId === currentFrameId
              ? currentFrameId
              : null,
        }
      : undefined;

    const enrichedDelta: Record<string, unknown> = {
      ...resolved.delta,
      ...(effectiveDuplicateMeta ? effectiveDuplicateMeta : {}),
      ...(isMoveOrSense && consecutiveInPlaceTurns >= 2
        ? { consecutive_turns_in_place: consecutiveInPlaceTurns }
        : {}),
      ...(isMoveOrSense && consecutiveInPlaceTurns >= 3
        ? { in_place_turn_stagnation: true }
        : {}),
      ...(i === lastToolIdx && additiveSteering.length > 0
        ? {
            live_user_steering: additiveSteering.map(({ speaker, text, timestamp }) => ({
              speaker, text, timestamp,
            })),
          }
        : {}),
      ...(i === lastToolIdx && subconsciousSteerNotices.length > 0
        ? {
            subconscious_observations: subconsciousSteerNotices.map(notice => ({
              event_id: notice.eventId,
              note: notice.note,
              ...(notice.personName ? { personName: notice.personName } : {}),
              ...(notice.greetedInParallel !== undefined ? { greetedInParallel: notice.greetedInParallel } : {}),
              ...(notice.spokenUtterance ? { spokenUtterance: notice.spokenUtterance } : {}),
              ...(notice.cueDesireTitle ? { cueDesireTitle: notice.cueDesireTitle } : {}),
              ...(notice.bearingDeg !== undefined ? { bearingDeg: notice.bearingDeg } : {}),
              ...(notice.rangeMeters !== undefined ? { rangeMeters: notice.rangeMeters } : {}),
              ...(notice.motionModulation ? { motionModulation: notice.motionModulation } : {}),
              timestamp: notice.timestamp,
            })),
          }
        : {}),
      ...(i === lastToolIdx && liveBodyEventNotices.length > 0
        ? { live_body_events: liveBodyEventNotices }
        : {}),
    };

    callHistory[item.canonicalKey] = {
      callId: item.toolCallId,
      status: resolved.status,
      frameId: currentFrameId,
      lastMotionCompletedAt,
      yawDeg: currentYawDeg,
    };

    const frame = resolved.imageFrame;
    let canAttachJpeg = Boolean(
      state.supportsImages && frame?.dataUrl && validEnvironmentJpegDataUrl(frame.dataUrl),
    );
    const stationaryDuplicate = Boolean(
      effectiveDuplicateMeta
      && !movedSincePrevCall
      && (
        effectiveDuplicateMeta.unchanged_since_frame_id
        || (
          typeof enrichedDelta.visual_change_ncc === 'number'
          && enrichedDelta.visual_change_ncc >= 0.94
          && (typeof enrichedDelta.visual_change_mad !== 'number' || enrichedDelta.visual_change_mad <= 2.0)
        )
      ),
    );
    if (canAttachJpeg && stationaryDuplicate && hasLiveImageInMessages(messages)) {
      enrichedDelta.image_already_in_context = true;
      canAttachJpeg = false;
    }
    if (canAttachJpeg) attachedNewImage = true;
    const vlmDataUrl = canAttachJpeg ? await projectVlmJpegDataUrl(frame!.dataUrl!) : '';
    const content: string | ProviderContentPart[] = canAttachJpeg
      ? [
          { type: 'text', text: JSON.stringify(enrichedDelta) },
          { type: 'image_url', image_url: { url: vlmDataUrl } },
        ]
      : JSON.stringify(enrichedDelta);

    messages.push({ role: 'tool', tool_call_id: item.toolCallId, content });
  }

  if (attachedNewImage) messages = evictSupersededStepImages(messages);
  return { messages, attachedNewImage };
}
