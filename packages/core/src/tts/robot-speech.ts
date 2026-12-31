import { storageClient } from '../storage/storage-client.js';
import {
  enqueueEnvironmentAction,
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
  summarizeEnvironmentBridgeState,
} from '../environment-interface/store.js';
import { emitCoarticulationSignal } from '../environment-interface/coarticulation.js';
import {
  discardRobotSpeech,
  scaleRobotSpeechVolume,
  stageRobotSpeech,
} from './robot-audio.js';
import { synthesizeKiolecPcm } from './kiolec-synth.js';
import { ROBOT_SPEECH_CHUNK_POLICY } from './speech-chunks.js';
import { createTTSService } from './tts.js';
import {
  computeRobotSpeechVolume,
  getTTSProviderCapabilities,
  normalizeTTSFeatureProviders,
  parseOptionalTTSVolumeConfig,
  resolveEffectiveTTSProvider,
  resolveFeatureTTSRoute,
  type TTSAffectScalars,
  type TTSDialogueMode,
  type TTSFeatureProviders,
  type TTSProvider,
  type TTSVolumeConfig,
} from './interface.js';
import { normalizeSpeechText } from './text-normalizer.js';
import type { EnvironmentAction } from '../environment-interface/types.js';

export interface SpeechOutputSettings {
  provider: string;
  innerProvider?: string;
  speakInnerDialogue?: boolean;
  featureProviders?: TTSFeatureProviders;
  volume?: Partial<TTSVolumeConfig>;
  robotVolumePercent?: number;
  outputTarget: 'local' | 'robot';
  speechDisabled: boolean;
}

export interface TTSBeatDeliveryReceipt {
  utteranceId?: string;
  deliveryId: string;
  accepted: boolean;
  reason?: string;
}

export interface TTSOutputDelivery {
  accepted: boolean;
  deliveryId: string;
  route: 'local' | 'robot';
  reason?: string;
  beatDeliveries?: TTSBeatDeliveryReceipt[];
}

/** Read existing receipts without taking a lease or delaying another channel. */
export function robotSpeechDeliveryProgress(
  delivery: { deliveryId: string; route: 'local' | 'robot' },
  events: import('../durable-execution/types.js').ExecutionEvent[],
): { deliveryId: string; status: string; actionIds: string[]; error?: unknown } {
  const base = { deliveryId: delivery.deliveryId, actionIds: [] as string[] }
  if (delivery.route !== 'robot') return { ...base, status: 'submitted_to_local_playback' }
  const receipt = events.find(event => event.kind === 'work_result'
    && (event.payload as any)?.effectId === delivery.deliveryId)?.payload as any
  if (!receipt) return { ...base, status: 'rendering' }
  if (receipt.result.state !== 'completed') return { ...base, status: receipt.result.state, error: receipt.result.error }
  const actionIds: string[] = receipt.result.result?.actionIds ?? []
  const feedback = actionIds.map(actionId => events.filter(event => event.kind === 'physical_result'
    && event.actionId === actionId).map(event => (event.payload as any).feedback).at(-1))
  const failure = feedback.find(item => item && ['failed', 'rejected', 'cancelled', 'expired', 'outcome_unknown'].includes(item.type))
  return { ...base, actionIds,
    status: failure?.type ?? (actionIds.length > 0 && feedback.every(item => item?.type === 'completed') ? 'completed' : 'playing'),
    ...(failure ? { error: failure.message } : {}) }
}

export interface RobotSpeechDelivery {
  actionId: string;
  requestId: string;
  totalChunks: number;
}

export interface RobotSpeechOptions {
  username: string;
  text: string;
  requestId: string;
  mode?: 'conversation' | 'inner';
  source?: string;
  innerMode?: boolean;
  affect?: TTSAffectScalars;
  signal?: AbortSignal;
  voice?: string;
  voiceId?: string;
  speed?: number;
  langCode?: string;
  sessionId?: string;
  utteranceId?: string;
  executionId?: string;
  beatIndex?: number;
}

function readVoiceConfig(username: string): Record<string, any> {
  const read = storageClient.readSync({
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    username,
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      return {};
    }
    throw new Error(`Voice configuration unavailable for ${username}: ${read.error || 'Unknown storage error'}`);
  }
  try {
    const parsed = JSON.parse(String(read.data ?? ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a configuration object');
    }
    return parsed as Record<string, any>;
  } catch (error) {
    throw new Error(
      `Invalid voice configuration for ${username}: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

export function getSpeechOutputSettings(username: string): SpeechOutputSettings {
  const config = readVoiceConfig(username);
  const rawInner = config.tts?.innerProvider;
  const featureProviders = normalizeTTSFeatureProviders(config.tts?.featureProviders);
  const parsedVolume = parseOptionalTTSVolumeConfig(config.tts?.volume) ?? undefined;
  const configuredRobotVolume = config.tts?.robotVolumePercent;
  const robotVolumePercent = typeof configuredRobotVolume === 'number'
    && Number.isFinite(configuredRobotVolume)
    && configuredRobotVolume >= 1
    && configuredRobotVolume <= 100
    ? configuredRobotVolume
    : undefined;
  return {
    provider: typeof config.tts?.provider === 'string' ? config.tts.provider : 'kokoro',
    ...(typeof rawInner === 'string' && rawInner.trim() ? { innerProvider: rawInner.trim() } : {}),
    speakInnerDialogue: config.tts?.speakInnerDialogue === true,
    ...(Object.keys(featureProviders).length > 0 ? { featureProviders } : {}),
    ...(parsedVolume && Object.keys(parsedVolume).length > 0 ? { volume: parsedVolume } : {}),
    ...(robotVolumePercent !== undefined ? { robotVolumePercent } : {}),
    outputTarget: config.tts?.outputTarget === 'robot' ? 'robot' : 'local',
    speechDisabled: config.tts?.speechDisabled === true,
  };
}

export function isInnerDialogueSpeechEnabled(username: string): boolean {
  if (!username || username === 'anonymous' || username === 'guest') return false;
  try {
    return getSpeechOutputSettings(username).speakInnerDialogue === true;
  } catch {
    return false;
  }
}

async function assertRobotSpeechEnabled(
  username: string,
  mode: TTSDialogueMode = 'conversation',
  source?: string,
): Promise<{ provider: TTSProvider; settings: SpeechOutputSettings }> {
  const { getSpeechOutputSettings: readCurrentSettings } = await import('./robot-speech.js');
  const settings = readCurrentSettings(username);
  if (settings.speechDisabled) {
    throw new DOMException('Speech is disabled by the main chat speaker control', 'AbortError');
  }
  if (settings.outputTarget !== 'robot') {
    throw new DOMException('Speech output target is no longer set to robot', 'AbortError');
  }
  const route = resolveFeatureTTSRoute(settings, { mode, source });
  if (route.muted) {
    throw new DOMException(`Speech is muted for feature: ${route.feature}`, 'AbortError');
  }
  const effectiveProvider = resolveEffectiveTTSProvider(settings, mode, source);
  if (!getTTSProviderCapabilities(effectiveProvider)?.robotSpeechFormat) {
    throw new Error(`Unsupported robot speech TTS provider: ${effectiveProvider}`);
  }
  return { provider: effectiveProvider as TTSProvider, settings };
}

export function getRobotSpeakerSession(): string | undefined {
  const observation = getLatestEnvironmentObservation();
  const body = observation?.state?.body;
  const speakerReady = body
    && typeof body === 'object'
    && !Array.isArray(body)
    && (body as Record<string, unknown>).speakerReady === true;
  return speakerReady ? observation?.sessionId : undefined;
}

function getActiveRobotFace(): string | undefined {
  const observation = getLatestEnvironmentObservation();
  const body = observation?.state?.body as Record<string, unknown> | undefined;
  return body && typeof body.activeFace === 'string' ? body.activeFace : undefined;
}

export function normalizeRobotSpeechText(text: string): string {
  return normalizeSpeechText(text);
}

/** Each synthesized chunk is admitted while subsequent audio is still rendering. */
export async function* prepareRobotSpeechChunks(
  options: RobotSpeechOptions,
): AsyncGenerator<{ action: Partial<EnvironmentAction>; index: number; totalChunks: number }> {
  const speechMode: TTSDialogueMode = options.mode ?? (options.innerMode ? 'inner' : 'conversation');
  const { provider: effectiveProvider, settings } = await assertRobotSpeechEnabled(
    options.username,
    speechMode,
    options.source,
  );
  const text = normalizeRobotSpeechText(options.text);
  if (!text) throw new Error('Robot speech contains no speakable text');
  const verifiedBridgeSessionId = resolveEnvironmentSessionId(options.sessionId, {
    fallbackToConnected: false,
    requireConnected: true,
  });
  const sessionId = verifiedBridgeSessionId || (() => {
    const speakerSessionId = getRobotSpeakerSession();
    const hasBridgeState = summarizeEnvironmentBridgeState().sessions.length > 0 || Boolean(speakerSessionId);
    return speakerSessionId || (!hasBridgeState && typeof options.sessionId === 'string' ? options.sessionId.trim() : '');
  })();
  if (!sessionId) throw new Error('The Environment Bridge robot speaker is not ready');
  const service = createTTSService(effectiveProvider, options.username, {
    mode: speechMode,
    source: options.source,
  });
  const { robotVolumePercent, kiolecForcePcmForVolume } = computeRobotSpeechVolume(
    settings,
    effectiveProvider,
    speechMode,
    options.source,
  );
  const innerMode = options.innerMode ?? (speechMode === 'inner');
  let count = 0;
  for await (const chunk of service.synthesizeRobotFrames(text, {
    signal: options.signal,
    voice: options.voiceId || options.voice,
    speakingRate: options.speed,
    langCode: options.langCode,
    requestId: options.requestId,
    chunkPolicy: ROBOT_SPEECH_CHUNK_POLICY,
    mode: speechMode,
    source: options.source,
    innerMode,
    affect: options.affect,
    robotVolumePercent,
  })) {
    options.signal?.throwIfAborted();
    await assertRobotSpeechEnabled(options.username, speechMode, options.source);
    const artifact = chunk.format === 'kiolec_v2'
      ? (kiolecForcePcmForVolume && robotVolumePercent !== undefined
        ? (() => {
            const rawPcm = synthesizeKiolecPcm(chunk.kiolec, getActiveRobotFace());
            const remainder = rawPcm.length % 640;
            const alignedPcm = remainder === 0
              ? rawPcm
              : Buffer.concat([rawPcm, Buffer.alloc(640 - remainder)]);
            return stageRobotSpeech({
              format: 'pcm_s16le',
              pcm: scaleRobotSpeechVolume(alignedPcm, robotVolumePercent),
              durationMs: Math.round((alignedPcm.length / 640) * 20),
            });
          })()
        : stageRobotSpeech({ format: 'kiolec_v2', kiolec: chunk.kiolec, durationMs: chunk.durationMs }))
      : stageRobotSpeech({ format: 'pcm_s16le', pcm: chunk.pcm, durationMs: chunk.durationMs });
    count++;
    yield {
      action: {
        type: 'speak',
        sessionId,
        speechArtifactId: artifact.id,
        speechDurationMs: artifact.durationMs,
        metadata: {
          owner: 'tts-out',
          speechFormat: artifact.format,
          ...(artifact.format === 'kiolec_v2' && artifact.kiolecBase64
            ? { speechKiolecBase64: artifact.kiolecBase64 }
            : {}),
          speechRequestId: options.requestId,
          speechChunkIndex: chunk.index,
          speechChunkCount: chunk.total,
          ...(options.utteranceId ? { speechUtteranceId: options.utteranceId } : {}),
          ...(options.executionId ? { speechExecutionId: options.executionId } : {}),
          ...(typeof options.beatIndex === 'number' ? { speechBeatIndex: options.beatIndex } : {}),
          ...(options.mode ? { speechMode: options.mode } : {}),
          ...(count === 1 ? { speechText: text.slice(0, 2000) } : {}),
        },
      },
      index: chunk.index,
      totalChunks: chunk.total,
    };
  }
  if (!count) throw new Error('TTS service returned no robot audio');
}

/** Finite Coordinator work; each synthesized chunk commits durably under its parent execution or falls back to direct Bridge admission. */
export async function runRobotSpeechWork(
  input: RobotSpeechOptions & { generation?: number },
  username: string,
  signal: AbortSignal,
): Promise<{ actionId: string; actionIds: string[] }> {
  const actionIds: string[] = [];
  const speechMode: TTSDialogueMode = input.mode ?? (input.innerMode ? 'inner' : 'conversation');
  try {
    await assertRobotSpeechEnabled(username, speechMode, input.source);
    const { admitDurableChildDispatch } = await import('../durable-execution/runtime.js');
    for await (const prepared of prepareRobotSpeechChunks({ ...input, username, signal })) {
      let artifactCommitted = false;
      try {
        signal.throwIfAborted();
        await assertRobotSpeechEnabled(username, speechMode, input.source);
        const durable = await admitDurableChildDispatch(
          username,
          `speech-chunk:${prepared.index}`,
          () => {
            const command = prepareEnvironmentCommand(prepared.action, {
              allowedActions: ['speak'],
              username,
              source: 'system',
              correlationId: input.requestId,
              idempotencyKey: `tts-work:${input.requestId}:${prepared.index}`,
            });
            return { actionId: String(command.input.id), payload: command };
          },
          {
            onCommitted: () => {
              artifactCommitted = true;
            },
          },
        );
        if (durable.admitted) {
          if (durable.reused && prepared.action.speechArtifactId) {
            discardRobotSpeech(prepared.action.speechArtifactId);
          }
          actionIds.push(durable.actionId!);
        } else {
          const action = enqueueEnvironmentAction(prepared.action, {
            allowedActions: ['speak'],
            username,
            source: 'system',
            correlationId: input.requestId,
            idempotencyKey: `tts-work:${input.requestId}:${prepared.index}`,
          });
          if (action.status === 'cancelled') {
            throw new DOMException(action.result?.message || 'Robot speech was cancelled', 'AbortError');
          }
          artifactCommitted = true;
          actionIds.push(action.id);
        }
      } catch (error) {
        if (!artifactCommitted && prepared.action.speechArtifactId) {
          discardRobotSpeech(prepared.action.speechArtifactId);
        }
        throw error;
      }
    }
    return { actionId: actionIds[0]!, actionIds };
  } catch (error) {
    if (input.utteranceId && actionIds.length === 0) {
      emitCoarticulationSignal({
        type: 'cancel',
        sessionId: input.sessionId,
        username,
        utteranceId: input.utteranceId,
        executionId: input.executionId,
        beatIndex: input.beatIndex,
        failOpen: true,
        reason: (error as Error).message,
      });
    }
    throw error;
  }
}

export async function renderRobotSpeech(options: RobotSpeechOptions): Promise<RobotSpeechDelivery> {
  let actionId = '';
  let totalChunks = 0;
  try {
    for await (const prepared of prepareRobotSpeechChunks(options)) {
      try {
        const action = enqueueEnvironmentAction(prepared.action, {
          allowedActions: ['speak'], username: options.username, source: 'system',
          correlationId: options.requestId, idempotencyKey: `tts-render:${options.requestId}:${prepared.index}`,
        });
        if (action.status === 'cancelled') {
          throw new DOMException(action.result?.message || 'Robot speech was cancelled', 'AbortError');
        }
        actionId ||= action.id;
        totalChunks = prepared.totalChunks;
      } catch (error) {
        if (prepared.action.speechArtifactId) discardRobotSpeech(prepared.action.speechArtifactId);
        throw error;
      }
    }
    return { actionId, requestId: options.requestId, totalChunks };
  } catch (error) {
    if (options.utteranceId && !actionId) {
      emitCoarticulationSignal({
        type: 'cancel',
        sessionId: options.sessionId,
        username: options.username,
        utteranceId: options.utteranceId,
        executionId: options.executionId,
        beatIndex: options.beatIndex,
        failOpen: true,
        reason: (error as Error).message,
      });
    }
    throw error;
  }
}
