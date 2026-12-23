import { storageClient } from '../storage-client.js';
import {
  enqueueEnvironmentAction,
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
  summarizeEnvironmentBridgeState,
} from '../environment-interface/store.js';
import { emitCoarticulationSignal } from '../environment-interface/coarticulation.js';
import {
  combineRobotSpeechWavChunks,
  discardRobotSpeech,
  scaleRobotSpeechVolume,
  stageRobotSpeech,
} from './robot-audio.js';
import { ROBOT_SPEECH_CHUNK_POLICY } from './speech-chunks.js';
import { createKokoroTTSService } from '../tts.js';
import { normalizeSpeechText } from './text-normalizer.js';
import type { EnvironmentAction } from '../environment-interface/types.js';

export interface SpeechOutputSettings {
  provider: string;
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

interface KokoroRobotSpeechOptions {
  username: string;
  text: string;
  requestId: string;
  mode?: 'conversation' | 'inner';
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
  return {
    provider: typeof config.tts?.provider === 'string' ? config.tts.provider : 'kokoro',
    outputTarget: config.tts?.outputTarget === 'robot' ? 'robot' : 'local',
    speechDisabled: config.tts?.speechDisabled === true,
  };
}

async function assertRobotSpeechEnabled(username: string): Promise<void> {
  const { getSpeechOutputSettings: readCurrentSettings } = await import('./robot-speech.js');
  const settings = readCurrentSettings(username);
  if (settings.speechDisabled) {
    throw new DOMException('Speech is disabled by the main chat speaker control', 'AbortError');
  }
  if (settings.outputTarget !== 'robot') {
    throw new DOMException('Speech output target is no longer set to robot', 'AbortError');
  }
  if (settings.provider !== 'kokoro') {
    throw new Error('Robot speech currently requires Kokoro');
  }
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

function getRobotVolumePercent(username: string): number | undefined {
  const config = readVoiceConfig(username);
  const configuredRobotVolume = config.tts?.robotVolumePercent;
  return typeof configuredRobotVolume === 'number'
    && Number.isFinite(configuredRobotVolume)
    && configuredRobotVolume >= 1
    && configuredRobotVolume <= 100
    ? configuredRobotVolume
    : undefined;
}

export function normalizeRobotSpeechText(text: string): string {
  return normalizeSpeechText(text);
}

/** Each synthesized chunk is admitted while subsequent audio is still rendering. */
export async function* prepareRobotSpeechChunks(
  options: KokoroRobotSpeechOptions,
): AsyncGenerator<{ action: Partial<EnvironmentAction>; index: number; totalChunks: number }> {
  await assertRobotSpeechEnabled(options.username);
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
  const service = createKokoroTTSService(options.username);
  const robotVolumePercent = getRobotVolumePercent(options.username);
  let count = 0;
  for await (const chunk of service.synthesizeStream(text, {
    signal: options.signal, voice: options.voiceId || options.voice,
    speakingRate: options.speed, langCode: options.langCode, requestId: options.requestId,
    chunkPolicy: ROBOT_SPEECH_CHUNK_POLICY,
  })) {
    options.signal?.throwIfAborted();
    await assertRobotSpeechEnabled(options.username);
    const rawAudio = combineRobotSpeechWavChunks([chunk.audio]);
    const leveledAudio = robotVolumePercent === undefined
      ? rawAudio
      : { pcm: scaleRobotSpeechVolume(rawAudio.pcm, robotVolumePercent), durationMs: rawAudio.durationMs };
    const artifact = stageRobotSpeech(leveledAudio);
    count++;
    yield { action: { type: 'speak', sessionId, speechArtifactId: artifact.id,
      speechDurationMs: artifact.durationMs, metadata: { owner: 'tts-out',
        speechRequestId: options.requestId, speechChunkIndex: chunk.index, speechChunkCount: chunk.total,
        ...(options.utteranceId ? { speechUtteranceId: options.utteranceId } : {}),
        ...(options.executionId ? { speechExecutionId: options.executionId } : {}),
        ...(typeof options.beatIndex === 'number' ? { speechBeatIndex: options.beatIndex } : {}),
        ...(options.mode ? { speechMode: options.mode } : {}),
        ...(count === 1 ? { speechText: text.slice(0, 2000) } : {}) } },
      index: chunk.index, totalChunks: chunk.total };
  }
  if (!count) throw new Error('Kokoro returned no robot audio');
}

/** Finite Coordinator work; each synthesized chunk commits durably under its parent execution or falls back to direct Bridge admission. */
export async function runRobotSpeechWork(
  input: KokoroRobotSpeechOptions & { generation?: number },
  username: string,
  signal: AbortSignal,
): Promise<{ actionId: string; actionIds: string[] }> {
  const actionIds: string[] = [];
  try {
    await assertRobotSpeechEnabled(username);
    const { admitDurableChildDispatch } = await import('../durable-execution/runtime.js');
    for await (const prepared of prepareRobotSpeechChunks({ ...input, username, signal })) {
      let artifactCommitted = false;
      try {
        signal.throwIfAborted();
        await assertRobotSpeechEnabled(username);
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

export async function renderRobotSpeech(options: KokoroRobotSpeechOptions): Promise<RobotSpeechDelivery> {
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
