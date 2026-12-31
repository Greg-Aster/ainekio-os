/**
 * TTS Node
 *
 * Delivers text through the configured Text-to-Speech output.
 * Has two input handles: conversation and innerDialogue
 * Browser playback uses the client queue; Body Control playback is
 * rendered server-side and sent through the existing Environment Bridge.
 *
 * The main ChatInterface speaker control owns enablement and destination for
 * every workflow, independently of source, dialogue mode, or visible UI panel.
 */

import { defineNode, type NodeDefinition } from '../types.js';
import { audit } from '../../audit.js';
import { getUserContext } from '../../context.js';
import { getUser } from '../../users.js';
import { queueTTS, getTTSQueueState, type TTSQueueItem } from '../../tts/delivery-queue.js';
import { registerLocalTTSUtteranceCorrelation } from '../../tts/local-playback-state.js';
import {
  getSpeechOutputSettings,
  getRobotSpeakerSession,
  isInnerDialogueSpeechEnabled,
  normalizeRobotSpeechText,
  renderRobotSpeech,
  type RobotSpeechDelivery,
  type SpeechOutputSettings,
  type TTSBeatDeliveryReceipt,
  type TTSOutputDelivery,
} from '../../tts/robot-speech.js';
import {
  getTTSProviderCapabilities,
  resolveEffectiveTTSProvider,
  resolveFeatureTTSRoute,
  type TTSAffectScalars,
} from '../../tts/interface.js';
import { readForegroundMindState } from '../../subconscious-governor/foreground-mind.js';
import { resolveEnvironmentSessionId, summarizeEnvironmentBridgeState } from '../../environment-interface/store.js';
import {
  emitCoarticulationSignal,
  type CoarticulatedSpeechBeat,
} from '../../environment-interface/coarticulation.js';
import type { GraphNodeExecution } from '../../durable-execution/graph-contract.js';

export type { TTSBeatDeliveryReceipt, TTSOutputDelivery } from '../../tts/robot-speech.js';
export type SpeechBeatInput = CoarticulatedSpeechBeat;

interface TTSOutputDependencies {
  getSettings: (username: string) => SpeechOutputSettings;
  getAffect: (username: string) => TTSAffectScalars | undefined;
  queue: typeof queueTTS;
  renderRobot: (options: {
    username: string;
    text: string;
    requestId: string;
    sessionId?: string;
    mode?: 'conversation' | 'inner';
    source?: string;
    innerMode?: boolean;
    affect?: TTSAffectScalars;
    utteranceId?: string;
    executionId?: string;
    beatIndex?: number;
    signal?: AbortSignal;
  }) => Promise<RobotSpeechDelivery>;
  createRequestId: () => string;
}

function readUserAffectScalars(username: string): TTSAffectScalars | undefined {
  if (!username || username === 'anonymous' || username === 'guest') return undefined;
  try {
    const affect = readForegroundMindState(username).affect;
    return {
      valence: affect.valence,
      arousal: affect.arousal,
      socialWarmth: affect.socialWarmth,
      restlessness: affect.restlessness,
      cognitiveLoad: affect.cognitiveLoad,
    };
  } catch {
    return undefined;
  }
}

const defaultTTSOutputDependencies: TTSOutputDependencies = {
  getSettings: getSpeechOutputSettings,
  getAffect: readUserAffectScalars,
  queue: queueTTS,
  renderRobot: renderRobotSpeech,
  createRequestId: () => `tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
};

export async function deliverTTSOutput(
  request: {
    username: string;
    text: string;
    mode: 'conversation' | 'inner';
    source: string;
    sessionId?: string;
    affect?: TTSAffectScalars;
    utteranceId?: string;
    executionId?: string;
    beatIndex?: number;
    afterUtteranceId?: string;
    generation?: number;
    execution?: GraphNodeExecution;
    signal?: AbortSignal;
  },
  dependencyOverrides: Partial<TTSOutputDependencies> = {},
): Promise<TTSOutputDelivery> {
  const dependencies = { ...defaultTTSOutputDependencies, ...dependencyOverrides };
  const settings = dependencies.getSettings(request.username);
  const route = settings.outputTarget;
  const failOpenCoarticulation = (reason: string) => {
    if (!request.utteranceId) return;
    emitCoarticulationSignal({
      type: 'cancel', sessionId: request.sessionId, username: request.username,
      utteranceId: request.utteranceId, executionId: request.executionId, beatIndex: request.beatIndex,
      failOpen: true, reason,
    });
  };
  const expectCoarticulation = (targetSessionId: string | undefined) => {
    if (!request.utteranceId || !targetSessionId || request.mode !== 'conversation') return;
    emitCoarticulationSignal({
      type: 'expect', sessionId: targetSessionId, username: request.username,
      utteranceId: request.utteranceId, executionId: request.executionId,
      beatIndex: request.beatIndex, afterUtteranceId: request.afterUtteranceId,
    });
  };

  if (!normalizeRobotSpeechText(request.text)) {
    const reason = 'Speech contains no speakable text';
    failOpenCoarticulation(reason);
    return { accepted: false, deliveryId: '', route, reason };
  }

  if (settings.speechDisabled) {
    const reason = 'Speech is disabled by the main chat speaker control';
    failOpenCoarticulation(reason);
    return { accepted: false, deliveryId: '', route, reason };
  }

  const featureRoute = resolveFeatureTTSRoute(settings, {
    source: request.source,
    mode: request.mode,
  });
  if (featureRoute.muted) {
    const reason = `Speech is muted for feature: ${featureRoute.feature}`;
    failOpenCoarticulation(reason);
    return { accepted: false, deliveryId: '', route, reason };
  }

  if (route === 'robot') {
    if (request.generation !== undefined && request.generation !== getTTSQueueState(request.username).generation) {
      const reason = 'Speech belongs to an interrupted user turn';
      failOpenCoarticulation(reason);
      return { accepted: false, deliveryId: '', route, reason };
    }
    const effectiveProvider = resolveEffectiveTTSProvider(settings, request.mode, request.source);
    if (!getTTSProviderCapabilities(effectiveProvider)?.robotSpeechFormat) {
      const reason = `Unsupported robot speech TTS provider: ${effectiveProvider}`;
      failOpenCoarticulation(reason);
      return { accepted: false, deliveryId: '', route: 'robot', reason };
    }
    const innerMode = request.mode === 'inner';
    const affect = request.affect ?? (effectiveProvider === 'kiolec'
      ? dependencies.getAffect(request.username)
      : undefined);

    try {
      const verifiedBridgeSessionId = resolveEnvironmentSessionId(request.sessionId, {
        fallbackToConnected: false,
        requireConnected: true,
      });
      const effectiveSessionId = verifiedBridgeSessionId || (() => {
        const speakerSessionId = getRobotSpeakerSession();
        const hasBridgeState = summarizeEnvironmentBridgeState().sessions.length > 0 || Boolean(speakerSessionId);
        return speakerSessionId || (!hasBridgeState && typeof request.sessionId === 'string' ? request.sessionId.trim() : '');
      })();
      if (request.execution) {
        if (!effectiveSessionId) {
          const reason = 'The Environment Bridge robot speaker is not ready';
          failOpenCoarticulation(reason);
          return { accepted: false, deliveryId: '', route: 'robot', reason };
        }
        request.signal?.throwIfAborted();
        expectCoarticulation(effectiveSessionId);
        const requestId = typeof request.beatIndex === 'number' && request.beatIndex > 0
          ? `${request.execution.occurrenceId}:beat:${request.beatIndex}`
          : request.execution.occurrenceId;
        const work = request.execution.dispatch({ kind: 'coordinator_work', payload: {
          type: 'generic', handler: 'tts.robot-speech', resource: 'robot-speech-render', executionScope: 'invocation', source: 'system',
          username: request.username, maxAttempts: 1,
          input: { text: request.text, mode: request.mode, source: request.source, sessionId: effectiveSessionId, requestId,
            generation: request.generation,
            ...(innerMode ? { innerMode: true } : {}),
            ...(affect ? { affect } : {}),
            ...(request.utteranceId ? { utteranceId: request.utteranceId } : {}),
            ...(request.executionId ? { executionId: request.executionId } : {}),
            ...(typeof request.beatIndex === 'number' ? { beatIndex: request.beatIndex } : {}) },
        } });
        return { accepted: true, deliveryId: work.effectId, route: 'robot' };
      }
      expectCoarticulation(effectiveSessionId);
      const delivery = await dependencies.renderRobot({
        username: request.username,
        text: request.text,
        requestId: dependencies.createRequestId(),
        sessionId: effectiveSessionId || undefined,
        mode: request.mode,
        source: request.source,
        ...(innerMode ? { innerMode: true } : {}),
        ...(affect ? { affect } : {}),
        ...(request.utteranceId ? { utteranceId: request.utteranceId } : {}),
        ...(request.executionId ? { executionId: request.executionId } : {}),
        ...(typeof request.beatIndex === 'number' ? { beatIndex: request.beatIndex } : {}),
        signal: request.signal,
      });
      return { accepted: true, deliveryId: delivery.actionId, route: 'robot' };
    } catch (error) {
      failOpenCoarticulation((error as Error).message);
      if (request.execution) throw error;
      return { accepted: false, deliveryId: '', route: 'robot', reason: (error as Error).message };
    }
  }

  const localConnectedSessionId = request.utteranceId && request.mode === 'conversation'
    ? (resolveEnvironmentSessionId(request.sessionId, { fallbackToConnected: true, requireConnected: true }) || undefined)
    : undefined;

  if (request.execution) {
    expectCoarticulation(localConnectedSessionId);
    const effect = request.execution.dispatch({ kind: 'local_tts', payload: {
      text: request.text, mode: request.mode, source: request.source,
      generation: request.generation, createdAt: Date.now(),
    } });
    if (request.utteranceId) {
      registerLocalTTSUtteranceCorrelation(effect.effectId, {
        utteranceId: request.utteranceId,
        executionId: request.executionId,
        beatIndex: request.beatIndex,
      });
    }
    return { accepted: true, deliveryId: effect.effectId, route: 'local' };
  }
  const item = dependencies.queue(
    request.username,
    request.text,
    request.mode,
    request.source,
    request.generation,
  );
  if (item?.id && request.utteranceId) {
    expectCoarticulation(localConnectedSessionId);
    registerLocalTTSUtteranceCorrelation(item.id, {
      utteranceId: request.utteranceId,
      executionId: request.executionId,
      beatIndex: request.beatIndex,
    });
  } else if (!item) {
    failOpenCoarticulation('TTS queue rejected the item');
  }
  return {
    accepted: Boolean(item),
    deliveryId: item?.id || '',
    route: 'local',
    reason: item ? undefined : 'TTS queue rejected the item',
  };
}

// ============================================================================
// TTS Node Definition
// ============================================================================

function resolveTargetUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) return fromContext;
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') return fromAls;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

export const TTSNode: NodeDefinition = defineNode({
  id: 'tts',
  name: 'TTS Output',
  category: 'output',
  inputs: [
    { name: 'conversation', type: 'string', optional: true, description: 'Text to speak in conversation mode' },
    { name: 'innerDialogue', type: 'string', optional: true, description: 'Text to speak in inner dialogue mode' },
    { name: 'text', type: 'string', optional: true, description: 'Text to speak (defaults to conversation mode)' },
    { name: 'sessionId', type: 'string', optional: true, description: 'Robot session receiving the speech.' },
    { name: 'speechBeats', type: 'array', optional: true, description: 'Ordered coarticulated speech beats ({ text, utteranceId, executionId, beatIndex }).' },
  ],
  outputs: [
    { name: 'queued', type: 'boolean', description: 'Whether text was accepted for TTS delivery' },
    { name: 'itemId', type: 'string', description: 'ID of the TTS queue item or robot speech action' },
    { name: 'delivery', type: 'object', optional: true },
    { name: 'text', type: 'string', description: 'Text accepted for TTS delivery' },
  ],
  properties: {
    source: '',
    defaultMode: 'conversation',
    muted: false,
  },
  propertySchemas: {
    source: {
      type: 'text',
      default: '',
      label: 'Source',
      description: 'Source identifier (e.g., curiosity, dreamer, reflector)',
    },
    defaultMode: {
      type: 'select',
      default: 'conversation',
      label: 'Default Mode',
      description: 'Mode to use when text input is connected instead of specific handles',
      options: [
        { value: 'conversation', label: 'Conversation' },
        { value: 'inner', label: 'Inner Dialogue' },
      ],
    },
    muted: {
      type: 'boolean',
      default: false,
      label: 'Muted',
      description: 'Non-destructively silence this TTS Output node while keeping its graph wiring intact',
    },
  },
  description: 'Delivers text through local playback or the Environment Mode robot speaker.',

  execute: async (inputs, context, properties) => {
    // Use profile username (never a raw unmapped userId UUID)
    const username = resolveTargetUsername(context);
    const nodeSource = (typeof context.ttsSource === 'string' && context.ttsSource.trim())
      || properties?.source
      || context.cognitiveMode
      || 'graph';
    const nodeDefaultMode: 'conversation' | 'inner' = properties?.defaultMode === 'inner' ? 'inner' : 'conversation';
    let featureRouteMuted = properties?.muted === true;
    if (username && username !== 'anonymous' && username !== 'guest') {
      try {
        const settings = getSpeechOutputSettings(username);
        const routeCheck = resolveFeatureTTSRoute(settings, {
          source: nodeSource,
          mode: nodeDefaultMode,
          nodeDefaultMuted: properties?.muted === true,
        });
        featureRouteMuted = routeCheck.muted;
      } catch {
        const unmutedByVoiceSetting = properties?.defaultMode === 'inner' && isInnerDialogueSpeechEnabled(username);
        featureRouteMuted = properties?.muted === true && !unmutedByVoiceSetting;
      }
    }
    if (featureRouteMuted) {
      const mutedUser = username;
      const rawMutedBeats = Array.isArray(inputs?.speechBeats) ? inputs.speechBeats : [];
      for (const entry of rawMutedBeats) {
        if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).utteranceId === 'string') {
          emitCoarticulationSignal({
            type: 'cancel',
            sessionId: typeof inputs?.sessionId === 'string' ? inputs.sessionId : undefined,
            username: mutedUser || undefined,
            utteranceId: String((entry as Record<string, unknown>).utteranceId),
            executionId: typeof (entry as Record<string, unknown>).executionId === 'string'
              ? String((entry as Record<string, unknown>).executionId)
              : undefined,
            failOpen: true,
            reason: 'TTS node is muted',
          });
        }
      }
      return {
        queued: false,
        itemId: '',
        text: '',
        conversationQueued: false,
        innerQueued: false,
        reason: 'TTS node is muted',
      };
    }

    console.log('[TTS Node] Execute called:', {
      username, contextUsername: context.username, contextUserId: context.userId,
      inputKeys: Object.keys(inputs || {}), hasInnerDialogue: !!inputs?.innerDialogue,
      hasConversation: !!inputs?.conversation, hasText: !!inputs?.text,
    });

    if (!username || username === 'anonymous' || username === 'guest') {
      console.log('[TTS Node] Skipping - no authenticated user');
      return { queued: false, reason: 'No authenticated user' };
    }

    const conversationText = inputs['conversation'] || inputs.conversation;
    const conversationStr = typeof conversationText === 'string'
      ? conversationText
      : conversationText?.response || conversationText?.question || conversationText?.content || '';
    const innerText = inputs['innerDialogue'] || inputs.innerDialogue;
    const innerStr = typeof innerText === 'string'
      ? innerText
      : innerText?.reflection || innerText?.dream || innerText?.response || innerText?.content || '';
    const genericText = inputs['text'] || inputs.text || inputs[0];
    const genericStr = typeof genericText === 'string'
      ? genericText
      : genericText?.response || genericText?.content || '';

    const source = nodeSource;
    const defaultMode = properties?.defaultMode || 'conversation';
    let queued = false;
    let conversationQueued = false;
    let innerQueued = false;
    let itemId = '';
    let spokenText = '';
    let lastDelivery: TTSOutputDelivery | undefined;

    console.log('[TTS Node] Parsed inputs:', {
      conversationLength: conversationStr?.length || 0, innerLength: innerStr?.length || 0,
      genericLength: genericStr?.length || 0, source, defaultMode,
    });

    const deliver = async (
      text: string,
      mode: 'conversation' | 'inner',
      beatMeta?: { utteranceId?: string; executionId?: string; beatIndex?: number; afterUtteranceId?: string },
    ): Promise<TTSOutputDelivery> => {
      const delivery = await deliverTTSOutput({
        username,
        text,
        mode,
        source,
        sessionId: typeof inputs.sessionId === 'string' ? inputs.sessionId : undefined,
        ...(beatMeta?.utteranceId ? { utteranceId: beatMeta.utteranceId } : {}),
        ...(beatMeta?.executionId ? { executionId: beatMeta.executionId } : {}),
        ...(typeof beatMeta?.beatIndex === 'number' ? { beatIndex: beatMeta.beatIndex } : {}),
        ...(beatMeta?.afterUtteranceId ? { afterUtteranceId: beatMeta.afterUtteranceId } : {}),
        execution: context.graphExecution,
        signal: context.abortSignal,
        generation: typeof context.ttsGeneration === 'number'
          ? context.ttsGeneration
          : undefined,
      });
      lastDelivery = delivery;
      if (!delivery.accepted) {
        console.warn(`[TTS Node] ${delivery.route} delivery skipped: ${delivery.reason}`);
        return delivery;
      }
      audit({
        category: 'action',
        level: 'info',
        event: delivery.route === 'robot' ? 'tts_robot_dispatched' : 'tts_queued',
        actor: 'tts-node',
        details: {
          mode,
          textLength: text.length,
          source,
          itemId: delivery.deliveryId,
          route: delivery.route,
        },
        metadata: { username },
      });
      return delivery;
    };

    const rawBeats = Array.isArray(inputs?.speechBeats) ? inputs.speechBeats : [];
    const parsedBeats: SpeechBeatInput[] = rawBeats
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
      .map((entry, idx) => ({
        text: typeof entry.text === 'string' ? entry.text.trim() : '',
        utteranceId: typeof entry.utteranceId === 'string' ? entry.utteranceId.trim() : '',
        ...(typeof entry.executionId === 'string' && entry.executionId.trim()
          ? { executionId: entry.executionId.trim() }
          : {}),
        beatIndex: typeof entry.beatIndex === 'number' && Number.isInteger(entry.beatIndex)
          ? entry.beatIndex
          : idx,
        ...(typeof entry.afterUtteranceId === 'string' && entry.afterUtteranceId.trim()
          ? { afterUtteranceId: entry.afterUtteranceId.trim() }
          : {}),
      }))
      .filter(entry => Boolean(entry.text && entry.utteranceId));

    if (parsedBeats.length > 0 && !innerStr?.trim()) {
      const beatMode: 'conversation' | 'inner' = context.composeTarget === 'inner' ? 'inner' : 'conversation';
      const beatDeliveries: TTSBeatDeliveryReceipt[] = [];
      const spokenBeatTexts: string[] = [];
      let primaryDeliveryId = '';
      let primaryRoute: 'local' | 'robot' = 'local';
      let firstRejectionReason: string | undefined;

      for (const beat of parsedBeats) {
        const delivery = await deliver(beat.text, beatMode, {
          utteranceId: beat.utteranceId,
          executionId: beat.executionId,
          beatIndex: beat.beatIndex,
          afterUtteranceId: beat.afterUtteranceId,
        });
        primaryRoute = delivery.route;
        beatDeliveries.push({
          utteranceId: beat.utteranceId,
          deliveryId: delivery.deliveryId,
          accepted: delivery.accepted,
          ...(delivery.reason ? { reason: delivery.reason } : {}),
        });
        if (delivery.accepted) {
          queued = true;
          if (beatMode === 'inner') innerQueued = true;
          else conversationQueued = true;
          if (!primaryDeliveryId) primaryDeliveryId = delivery.deliveryId;
          spokenBeatTexts.push(beat.text);
        } else if (!firstRejectionReason && delivery.reason) {
          firstRejectionReason = delivery.reason;
        }
      }

      const joinedBeatText = spokenBeatTexts.join(' ').trim();
      const aggregateDelivery: TTSOutputDelivery = {
        accepted: queued,
        deliveryId: primaryDeliveryId,
        route: primaryRoute,
        ...(!queued && firstRejectionReason ? { reason: firstRejectionReason } : {}),
        beatDeliveries,
      };
      return {
        queued,
        itemId: primaryDeliveryId,
        text: joinedBeatText,
        conversationQueued,
        innerQueued,
        delivery: aggregateDelivery,
      };
    }

    // A response generated for an explicit Inner compose turn remains inner
    // dialogue even when an older graph connects it to the conversation handle.
    if (context.composeTarget === 'inner' && conversationStr?.trim()) {
      const delivery = await deliver(conversationStr, 'inner');
      return {
        queued: delivery.accepted,
        itemId: delivery.deliveryId,
        text: conversationStr,
        conversationQueued: false,
        innerQueued: delivery.accepted,
        delivery,
      };
    }

    // Deliver conversation text
    if (conversationStr?.trim()) {
      const delivery = await deliver(conversationStr, 'conversation');
      if (delivery.accepted) {
        queued = true;
        conversationQueued = true;
        itemId = delivery.deliveryId;
        spokenText = conversationStr;
      }
    }

    // Deliver inner dialogue text
    if (innerStr?.trim()) {
      const delivery = await deliver(innerStr, 'inner');
      if (delivery.accepted) {
        queued = true;
        innerQueued = true;
        itemId = delivery.deliveryId;
        spokenText = innerStr;
      }
    }

    // Deliver generic text only when neither specific input handle supplied text
    if (!conversationStr?.trim() && !innerStr?.trim() && genericStr?.trim()) {
      const mode = defaultMode as 'conversation' | 'inner';
      const delivery = await deliver(genericStr, mode);
      if (delivery.accepted) {
        queued = true;
        if (mode === 'inner') innerQueued = true;
        else conversationQueued = true;
        itemId = delivery.deliveryId;
        spokenText = genericStr;
      }
    }

    return {
      queued,
      itemId,
      text: spokenText,
      conversationQueued,
      innerQueued,
      delivery: lastDelivery,
    };
  },
});
