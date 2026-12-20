import { transcribeAudio } from '@metahuman/core';
import type { EnvironmentObservation } from '@metahuman/core/environment-interface';
import {
  parseAudioUtteranceMessage,
  transcribeAudioUtterance,
  type AudioUtteranceMetadata,
  type ParsedAudioUtterance,
} from './audio-transport.js';
import type { DiagnosticEvent, DiagnosticWindow } from './bridge-diagnostics.js';
import { postDiagnosticAudio, postJson, type BridgeConfig } from './core-transport.js';

const MAX_PENDING_AUDIO_UTTERANCES = 2;

export interface BridgeAudioQueueParams {
  config: BridgeConfig;
  logPrefix: string;
  protocolVersion: number;
  localAbortSignal: AbortSignal;
  diagnostics: DiagnosticWindow;
  recordEvent: (event: DiagnosticEvent) => void;
  setSessionId: (sessionId: string) => void;
  getLatestObservation: () => EnvironmentObservation | undefined;
  sendMessage: (message: Record<string, unknown>, requireOpen?: boolean) => void;
}

export interface BridgeAudioQueue {
  enqueue: (raw: Buffer) => void;
  getPendingCount: () => number;
  drain: () => Promise<void>;
}

export function createBridgeAudioQueue(params: BridgeAudioQueueParams): BridgeAudioQueue {
  const {
    config,
    logPrefix,
    protocolVersion,
    localAbortSignal,
    diagnostics,
    recordEvent,
    setSessionId,
    getLatestObservation,
    sendMessage,
  } = params;

  let pendingAudioUtterances = 0;
  let audioQueue: Promise<void> = Promise.resolve();
  const mediaUploads = new Set<Promise<void>>();

  const sendAudioResult = (
    metadata: Pick<AudioUtteranceMetadata, 'utteranceId'>,
    status: 'completed' | 'ignored' | 'failed',
    message: string,
    transcript?: string,
  ) => {
    sendMessage({
      type: 'audio.utterance.result',
      version: protocolVersion,
      utteranceId: metadata.utteranceId,
      status,
      message: message.slice(0, 256),
      ...(typeof transcript === 'string' && transcript.trim() ? { transcript: transcript.trim() } : {}),
      timestamp: new Date().toISOString(),
    });
  };

  const enqueueAudioUtterance = (raw: Buffer) => {
    let utterance: ParsedAudioUtterance;
    try {
      utterance = parseAudioUtteranceMessage(raw);
    } catch (error) {
      console.error(`${logPrefix} rejected audio utterance: ${(error as Error).message}`);
      return;
    }
    const latestObservation = getLatestObservation();
    if (!latestObservation) {
      sendAudioResult(utterance.metadata, 'failed', 'Environment observation is not ready');
      return;
    }
    if (utterance.metadata.sessionId !== latestObservation.sessionId) {
      sendAudioResult(utterance.metadata, 'failed', 'Audio utterance session does not match the connected environment');
      return;
    }
    const sourceObservation = latestObservation;
    setSessionId(sourceObservation.sessionId);
    if (pendingAudioUtterances >= MAX_PENDING_AUDIO_UTTERANCES) {
      sendAudioResult(utterance.metadata, 'failed', 'Transcription queue is full');
      return;
    }
    pendingAudioUtterances += 1;
    const displayEnabled = sourceObservation.capabilities.expressionFeedback === true;
    const displayUpdate = async (stage: 'processing' | 'ignored' | 'failed') => {
      if (!displayEnabled) return;
      try {
        await postJson(config, '/api/environment-bridge/telemetry', {
          sessionId: utterance.metadata.sessionId,
          displayLifecycle: { utteranceId: utterance.metadata.utteranceId, stage },
        }, localAbortSignal);
      } catch (error) {
        console.error(`${logPrefix} display feedback ${stage} was not admitted: ${(error as Error).message}`);
      }
    };
    // Display admission and transcription proceed in parallel. Only this
    // utterance's terminal indication follows its own start admission.
    const displayStarted = displayUpdate('processing');
    const finishAudio = (status: 'completed' | 'ignored' | 'failed', message: string, transcript?: string) => {
      sendAudioResult(utterance.metadata, status, message, transcript);
      if (status !== 'completed') void displayStarted.then(() => displayUpdate(status));
    };
    diagnostics.robotId = utterance.metadata.robotId;
    diagnostics.audioUtterances += 1;
    diagnostics.audioBytes += raw.length;
    recordEvent({
      timestamp: utterance.metadata.endedAt,
      kind: 'audio.utterance',
      bytes: raw.length,
      status: utterance.metadata.truncated ? 'truncated' : 'complete',
      message: utterance.metadata.utteranceId,
    });
    if (utterance.metadata.format === 'wav') {
      const mediaUpload = postDiagnosticAudio(config, utterance, localAbortSignal).catch(error => {
        recordEvent({
          timestamp: new Date().toISOString(),
          kind: 'audio.monitor.failed',
          status: 'failed',
          message: (error as Error).message,
        });
      });
      mediaUploads.add(mediaUpload);
      void mediaUpload.finally(() => mediaUploads.delete(mediaUpload));
    }
    const processUtterance = async () => {
      try {
        if (localAbortSignal.aborted) return;
        diagnostics.transcriptionStatus = 'transcribing';
        const observation = await transcribeAudioUtterance(
          utterance,
          sourceObservation,
          transcribeAudio,
          undefined,
          localAbortSignal,
        );
        if (!observation) {
          diagnostics.transcriptionStatus = 'ignored';
          finishAudio('ignored', 'No speech was transcribed');
          return;
        }
        if (localAbortSignal.aborted) return;
        const admission = await postJson(
          config,
          '/api/environment-bridge/observation',
          observation as unknown as Record<string, unknown>,
          localAbortSignal,
        );
        if (admission?.graphQueued === false) {
          const reason = typeof admission.reason === 'string' ? admission.reason : 'not_admitted';
          if (admission.suppressed === true || reason === 'local_tts_echo') {
            diagnostics.transcriptionStatus = 'ignored';
            recordEvent({
              timestamp: observation.timestamp,
              kind: 'audio.transcription',
              status: 'ignored',
              message: `Suppressed (${reason})`,
            });
            finishAudio('ignored', 'Suppressed local TTS playback echo');
            return;
          }
          throw new Error(
            reason === 'no_active_authorized_user'
              ? 'Sign in to MetaHuman as the owner to process spoken input'
              : `Utterance was not admitted (${reason})`,
          );
        }
        diagnostics.transcriptionStatus = 'completed';
        diagnostics.transcript = observation.text?.[0]?.text;
        recordEvent({
          timestamp: observation.timestamp,
          kind: 'audio.transcription',
          status: 'completed',
          message: diagnostics.transcript,
        });
        finishAudio('completed', 'Utterance transcribed', diagnostics.transcript);
        console.log(
          `${logPrefix} transcribed utterance=${utterance.metadata.utteranceId}`
          + ` durationMs=${utterance.metadata.durationMs}`,
        );
      } catch (error) {
        if (localAbortSignal.aborted || (error as Error)?.name === 'AbortError') {
          return;
        }
        const message = (error as Error).message;
        diagnostics.transcriptionStatus = 'failed';
        recordEvent({
          timestamp: new Date().toISOString(),
          kind: 'audio.transcription',
          status: 'failed',
          message,
        });
        console.error(
          `${logPrefix} transcription failed utterance=${utterance.metadata.utteranceId}: ${message}`,
        );
        finishAudio('failed', message);
      } finally {
        pendingAudioUtterances -= 1;
      }
    };
    audioQueue = audioQueue.then(processUtterance, processUtterance);
  };

  return {
    enqueue: enqueueAudioUtterance,
    getPendingCount: () => pendingAudioUtterances,
    drain: async () => {
      await audioQueue;
      await Promise.allSettled(mediaUploads);
    },
  };
}
