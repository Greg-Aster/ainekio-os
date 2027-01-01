/**
 * STT Submission & Smart Turn v3 Incomplete-Turn Hold Controller
 */

import { get, type Writable } from 'svelte/store';
import { apiFetch } from '../api-config';
import {
  INCOMPLETE_TURN_HOLD_MS,
  VAD_SAMPLE_RATE,
  concatFloat32Segments,
  encodePcm16Wav,
} from './microphone-audio-utils';

export interface SttSubmitterDeps {
  isCleanedUp: () => boolean;
  isComponentMounted: () => boolean;
  getMinDurationMs: () => number;
  getSessionToken: () => number;
  isConversationMode: Writable<boolean>;
  isRecording: Writable<boolean>;
  getPendingTurnSegments: () => Float32Array[];
  clearPendingTurnSegments: () => void;
  setIncompleteTurnTimer: (id: ReturnType<typeof setTimeout> | null) => void;
  clearIncompleteTurnTimer: () => void;
  scheduleTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTrackedTimer: (id: ReturnType<typeof setTimeout> | null) => null;
  updateTurnState: () => void;
  safeOnTranscript: (transcript: string, autoSend: boolean) => void;
  safeOnSystemMessage: (message: string) => void;
}

export function createSttSubmitter(deps: SttSubmitterDeps) {
  const activeSttControllers = new Set<AbortController>();

  async function submitPcmSamplesToStt(
    samples: Float32Array,
    opts: { checkTurn: boolean; autoSend: boolean; originToken: number },
  ): Promise<void> {
    if (deps.isCleanedUp() || !deps.isComponentMounted()) return;
    const durationMs = (samples.length / VAD_SAMPLE_RATE) * 1000;
    if (samples.length === 0 || durationMs < deps.getMinDurationMs()) {
      deps.updateTurnState();
      return;
    }

    const wavBuffer = encodePcm16Wav(samples, VAD_SAMPLE_RATE);
    const controller = new AbortController();
    activeSttControllers.add(controller);
    deps.updateTurnState();

    let timedOut = false;
    const STT_TIMEOUT_MS = 30000;
    const timeoutId = deps.scheduleTimer(() => {
      timedOut = true;
      controller.abort();
    }, STT_TIMEOUT_MS);

    try {
      const query = opts.checkTurn ? '/api/stt?format=wav&checkTurn=1' : '/api/stt?format=wav';
      const res = await apiFetch(query, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wavBuffer,
        signal: controller.signal,
      });

      if (deps.isCleanedUp() || !deps.isComponentMounted()) return;

      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        if (res.status === 500 && errorText.includes('WHISPER_LOADING')) {
          deps.safeOnSystemMessage('⏳ Voice recognition is still loading... please wait a moment and try again.');
        }
        return;
      }

      const data = await res.json().catch(() => null);
      if (deps.isCleanedUp() || !deps.isComponentMounted()) return;

      // Smart Turn v3 judged the user is pausing mid-thought: hold accumulated audio for continuation.
      if (opts.checkTurn && data?.turnComplete === false) {
        if (opts.originToken === deps.getSessionToken() && get(deps.isConversationMode)) {
          deps.clearIncompleteTurnTimer();
          deps.setIncompleteTurnTimer(
            deps.scheduleTimer(() => {
              deps.setIncompleteTurnTimer(null);
              if (opts.originToken !== deps.getSessionToken() || !get(deps.isConversationMode) || get(deps.isRecording)) {
                return;
              }
              const held = concatFloat32Segments(deps.getPendingTurnSegments());
              deps.clearPendingTurnSegments();
              if (held.length > 0) {
                void submitPcmSamplesToStt(held, {
                  checkTurn: false,
                  autoSend: true,
                  originToken: opts.originToken,
                });
              }
            }, INCOMPLETE_TURN_HOLD_MS),
          );
        }
        return;
      }

      // Turn is complete: clear accumulated turn segments and deliver transcript.
      if (opts.originToken === deps.getSessionToken()) {
        deps.clearPendingTurnSegments();
        deps.clearIncompleteTurnTimer();
      }

      const transcript = typeof data?.transcript === 'string' ? data.transcript.trim() : '';
      if (transcript) {
        deps.safeOnTranscript(transcript, opts.autoSend);
      } else if (!opts.autoSend) {
        deps.safeOnSystemMessage('🎤 No speech was detected. Try again and speak a little longer.');
      }
    } catch (err) {
      if (deps.isCleanedUp() || !deps.isComponentMounted()) return;
      if (err instanceof Error && err.name === 'AbortError') {
        if (timedOut) {
          deps.safeOnSystemMessage('⏱️ Voice recognition timed out. The system may be busy - please try again.');
        }
      } else {
        deps.safeOnSystemMessage('❌ Voice recognition failed. Please try again.');
      }
    } finally {
      deps.clearTrackedTimer(timeoutId);
      activeSttControllers.delete(controller);
      deps.updateTurnState();
    }
  }

  function abortAll(): void {
    for (const controller of activeSttControllers) {
      controller.abort();
    }
    activeSttControllers.clear();
  }

  return {
    submitPcmSamplesToStt,
    abortAll,
    hasInFlightRequests: () => activeSttControllers.size > 0,
  };
}
