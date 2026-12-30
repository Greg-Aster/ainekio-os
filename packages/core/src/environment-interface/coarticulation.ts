import type { EmbodiedTurnOrigin } from '../infrastructure/conversation-activity.js';
import type { ActionCoarticulationEnvelope } from './types.js';

const COARTICULATION_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,200}$/;

export interface CoarticulatedSpeechBeat {
  text: string;
  utteranceId: string;
  executionId?: string;
  beatIndex?: number;
  afterUtteranceId?: string;
}

export interface CoarticulationExpectationSignal {
  type: 'expect' | 'cancel';
  sessionId?: string;
  username?: string;
  utteranceId: string;
  executionId?: string;
  beatIndex?: number;
  afterUtteranceId?: string;
  synthLeaseMs?: number;
  failOpen?: boolean;
  reason?: string;
}

const coarticulationSignalListeners = new Set<(signal: CoarticulationExpectationSignal) => void>();

export function emitCoarticulationSignal(signal: CoarticulationExpectationSignal): void {
  const cleanUtt = typeof signal.utteranceId === 'string' ? signal.utteranceId.trim() : '';
  if (!cleanUtt || !COARTICULATION_ID_PATTERN.test(cleanUtt)) return;
  const normalized: CoarticulationExpectationSignal = {
    ...signal,
    utteranceId: cleanUtt,
    ...(typeof signal.executionId === 'string' && COARTICULATION_ID_PATTERN.test(signal.executionId.trim())
      ? { executionId: signal.executionId.trim() }
      : { executionId: undefined }),
    ...(typeof signal.afterUtteranceId === 'string' && COARTICULATION_ID_PATTERN.test(signal.afterUtteranceId.trim())
      ? { afterUtteranceId: signal.afterUtteranceId.trim() }
      : { afterUtteranceId: undefined }),
  };
  for (const listener of coarticulationSignalListeners) {
    try {
      listener(normalized);
    } catch {
      // Listener errors must never disrupt TTS or motion admission.
    }
  }
}

export function formatCoarticulationStreamPayload(
  sessionId: string,
  sig: CoarticulationExpectationSignal,
): Record<string, unknown> {
  return {
    sessionId,
    action: sig.type,
    utteranceId: sig.utteranceId,
    ...(sig.executionId ? { executionId: sig.executionId } : {}),
    ...(typeof sig.beatIndex === 'number' ? { beatIndex: sig.beatIndex } : {}),
    ...(sig.afterUtteranceId ? { afterUtteranceId: sig.afterUtteranceId } : {}),
    ...(typeof sig.synthLeaseMs === 'number' ? { synthLeaseMs: sig.synthLeaseMs } : {}),
    ...(sig.failOpen !== undefined ? { failOpen: sig.failOpen } : {}),
    ...(sig.reason ? { reason: sig.reason } : {}),
  };
}

export function subscribeCoarticulationSignals(
  listener: (signal: CoarticulationExpectationSignal) => void,
): () => void {
  coarticulationSignalListeners.add(listener);
  return () => {
    coarticulationSignalListeners.delete(listener);
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSpokenKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeAutonomousSilence(text: string, origin: EmbodiedTurnOrigin): string {
  const trimmed = text.trim();
  if (origin === 'autonomy' && (!trimmed || /^\[?\s*silent\s*\]?$/i.test(trimmed))) return '';
  return trimmed;
}

const PURE_ASTERISK_STAGE_DIRECTION_LINE_RE = /^\s*(?:(?<!\*)\*[^*\n]+\*(?!\*)[.,!?;:\s]*)+$/gm;
const INLINE_SINGLE_ASTERISK_STAGE_DIRECTION_RE = /(?<!\*)\*[^*\n]+\*(?!\*)/g;

/**
 * Strips pure single-asterisk `*stage direction*` lines from `assistant.content`
 * (preserving `**bold**` markdown), and when the step also carries an explicit
 * `speak_aloud(mode="conversation")` call, strips inline `*stage direction*`
 * spans so stage directions never leak into Kokoro TTS alongside `speak_aloud`.
 */
export function stripAssistantStageDirections(
  raw: string,
  hasExplicitConversationSpeakAloud = false,
): string {
  if (!raw) return '';
  let cleaned = raw.replace(PURE_ASTERISK_STAGE_DIRECTION_LINE_RE, '');
  if (hasExplicitConversationSpeakAloud) {
    cleaned = cleaned.replace(INLINE_SINGLE_ASTERISK_STAGE_DIRECTION_RE, ' ');
  }
  return cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeActionCoarticulation(
  raw: ActionCoarticulationEnvelope | undefined,
): ActionCoarticulationEnvelope | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) throw new Error('Invalid coarticulation envelope');
  const utteranceId = typeof raw.utteranceId === 'string' ? raw.utteranceId.trim() : '';
  if (!COARTICULATION_ID_PATTERN.test(utteranceId)) throw new Error('Invalid coarticulation utteranceId');
  let executionId: string | undefined;
  if (raw.executionId !== undefined) {
    if (typeof raw.executionId !== 'string' || !COARTICULATION_ID_PATTERN.test(raw.executionId.trim())) {
      throw new Error('Invalid coarticulation executionId');
    }
    executionId = raw.executionId.trim();
  }
  const beatIndex = raw.beatIndex ?? 0;
  if (typeof beatIndex !== 'number' || !Number.isInteger(beatIndex) || beatIndex < 0 || beatIndex > 1024) {
    throw new Error('Invalid coarticulation beatIndex');
  }
  let afterUtteranceId: string | undefined;
  if (raw.afterUtteranceId !== undefined) {
    if (typeof raw.afterUtteranceId !== 'string' || !COARTICULATION_ID_PATTERN.test(raw.afterUtteranceId.trim())) {
      throw new Error('Invalid coarticulation afterUtteranceId');
    }
    const trimmedAfter = raw.afterUtteranceId.trim();
    if (trimmedAfter !== utteranceId) afterUtteranceId = trimmedAfter;
  }
  const syncOn = raw.syncOn ?? 'speech_onset';
  if (syncOn !== 'speech_onset' && syncOn !== 'immediate') throw new Error('Invalid coarticulation syncOn');
  const rawTimeout = raw.armTimeoutMs ?? (syncOn === 'speech_onset' ? 900 : 0);
  if (typeof rawTimeout !== 'number' || !Number.isInteger(rawTimeout) || rawTimeout < 0 || rawTimeout > 1000) {
    throw new Error('Invalid coarticulation armTimeoutMs');
  }
  const sustainFaceUntilSpeechEnd = raw.sustainFaceUntilSpeechEnd ?? (syncOn === 'speech_onset');
  if (typeof sustainFaceUntilSpeechEnd !== 'boolean') {
    throw new Error('Invalid coarticulation sustainFaceUntilSpeechEnd');
  }
  if (raw.hasExplicitFace !== undefined && typeof raw.hasExplicitFace !== 'boolean') {
    throw new Error('Invalid coarticulation hasExplicitFace');
  }
  return {
    utteranceId,
    ...(executionId ? { executionId } : {}),
    beatIndex,
    ...(afterUtteranceId ? { afterUtteranceId } : {}),
    syncOn,
    armTimeoutMs: rawTimeout,
    sustainFaceUntilSpeechEnd,
    ...(raw.hasExplicitFace ? { hasExplicitFace: true } : {}),
  };
}

export interface ParsedToolCallForCoarticulation {
  toolName: string;
  parsed: { args: Record<string, unknown>; error?: string };
}

export interface PlannedStepCoarticulation {
  speechBeats: CoarticulatedSpeechBeat[];
  coarticulationByIndex: Map<number, ActionCoarticulationEnvelope>;
  speechUtteranceIdByIndex: Map<number, string>;
  leadingAssistantSpeechText: string;
  lastConversationUtteranceId?: string;
}

export function resolveLeadingNonTerminalAssistantSpeech(params: {
  parsedToolCalls: readonly ParsedToolCallForCoarticulation[];
  priorSpokenConversationParts: readonly string[];
  assistantText: string;
  origin: EmbodiedTurnOrigin;
  isInnerCompose: boolean;
}): string {
  if (params.isInnerCompose || params.origin === 'autonomy') return '';
  if (params.parsedToolCalls.length === 0) return '';
  const hasTerminalCall = params.parsedToolCalls.some(
    entry => entry.toolName === 'complete_or_park_objective',
  );
  if (hasTerminalCall) return '';
  const hasExplicitConversationSpeakAloud = params.parsedToolCalls.some(entry => {
    if (entry.parsed.error || entry.toolName !== 'speak_aloud') return false;
    const mode = entry.parsed.args.mode === 'inner' ? 'inner' : 'conversation';
    const text = typeof entry.parsed.args.text === 'string' ? entry.parsed.args.text.trim() : '';
    return mode === 'conversation' && Boolean(text);
  });
  const strippedAssistantText = stripAssistantStageDirections(
    params.assistantText,
    hasExplicitConversationSpeakAloud,
  );
  const candidate = normalizeAutonomousSilence(strippedAssistantText, params.origin);
  if (!candidate) return '';
  const normCandidate = normalizeSpokenKey(candidate);
  if (!normCandidate) return '';
  const normPriorJoined = normalizeSpokenKey(params.priorSpokenConversationParts.join(' '));
  if (
    normCandidate === normPriorJoined
    || params.priorSpokenConversationParts.some(part => normalizeSpokenKey(part) === normCandidate)
  ) {
    return '';
  }
  const carriedBySpeakAloud = params.parsedToolCalls.some(entry => {
    if (entry.parsed.error || entry.toolName !== 'speak_aloud') return false;
    const mode = entry.parsed.args.mode === 'inner' ? 'inner' : 'conversation';
    if (mode !== 'conversation') return false;
    const text = typeof entry.parsed.args.text === 'string' ? entry.parsed.args.text.trim() : '';
    return Boolean(text) && normalizeSpokenKey(text) === normCandidate;
  });
  if (carriedBySpeakAloud) return '';
  return candidate;
}

export function planEmbodiedToolStepCoarticulation(params: {
  executionId?: string;
  stepCount: number;
  parsedToolCalls: readonly ParsedToolCallForCoarticulation[];
  priorSpokenConversationParts: readonly string[];
  priorStepWasSoloConversationSpeech: boolean;
  priorLastConversationUtteranceId?: string;
  assistantText: string;
  origin: EmbodiedTurnOrigin;
  isInnerCompose: boolean;
  speechDeliveryEnabled: boolean;
}): PlannedStepCoarticulation {
  const speechBeats: CoarticulatedSpeechBeat[] = [];
  const coarticulationByIndex = new Map<number, ActionCoarticulationEnvelope>();
  const speechUtteranceIdByIndex = new Map<number, string>();
  let runningLast = params.priorLastConversationUtteranceId;
  const leadingAssistantSpeechText = resolveLeadingNonTerminalAssistantSpeech({
    parsedToolCalls: params.parsedToolCalls,
    priorSpokenConversationParts: params.priorSpokenConversationParts,
    assistantText: params.assistantText,
    origin: params.origin,
    isInnerCompose: params.isInnerCompose,
  });

  if (!params.executionId) {
    return {
      speechBeats,
      coarticulationByIndex,
      speechUtteranceIdByIndex,
      leadingAssistantSpeechText,
      lastConversationUtteranceId: runningLast,
    };
  }

  const executionId = params.executionId;
  const simulatedSpoken = [...params.priorSpokenConversationParts];
  if (leadingAssistantSpeechText) {
    const leadingBeatIndex = speechBeats.length;
    const leadingUtteranceId = `${executionId}:step:${params.stepCount}:beat:${leadingBeatIndex}`;
    simulatedSpoken.push(leadingAssistantSpeechText);
    speechBeats.push({
      text: leadingAssistantSpeechText,
      utteranceId: leadingUtteranceId,
      executionId,
      beatIndex: leadingBeatIndex,
      ...(runningLast ? { afterUtteranceId: runningLast } : {}),
    });
    runningLast = leadingUtteranceId;
  }

  const outwardSpeechByIndex = new Map<number, string>();
  const hasAnySpeakAloudCall = params.parsedToolCalls.some(entry => entry.toolName === 'speak_aloud');
  const allTerminalOnly = params.parsedToolCalls.every(entry => entry.toolName === 'complete_or_park_objective');

  for (let idx = 0; idx < params.parsedToolCalls.length; idx++) {
    const entry = params.parsedToolCalls[idx]!;
    if (entry.parsed.error) continue;
    const a = entry.parsed.args;
    if (entry.toolName === 'speak_aloud') {
      const text = typeof a.text === 'string' ? a.text.trim() : '';
      const mode = params.isInnerCompose || a.mode === 'inner' ? 'inner' : 'conversation';
      if (mode === 'conversation' && text) {
        const normText = normalizeSpokenKey(text);
        const normJoined = normalizeSpokenKey(simulatedSpoken.join(' '));
        const alreadySpoken = Boolean(normText) && (
          normText === normJoined || simulatedSpoken.some(part => normalizeSpokenKey(part) === normText)
        );
        if (!alreadySpoken) {
          simulatedSpoken.push(text);
          outwardSpeechByIndex.set(idx, text);
        }
      }
    } else if (entry.toolName === 'complete_or_park_objective' && !params.isInnerCompose) {
      const explicitSpeakFinal = typeof a.speak_final === 'string' && a.speak_final.trim() ? a.speak_final : '';
      const fallbackReply = !explicitSpeakFinal && params.assistantText.trim() && !hasAnySpeakAloudCall
        ? params.assistantText
        : '';
      const rawSpeakFinal = (explicitSpeakFinal || fallbackReply)
        ? normalizeAutonomousSilence(explicitSpeakFinal || fallbackReply, params.origin)
        : '';
      const isTerminalOnlyAfterSoloSpeech = params.priorStepWasSoloConversationSpeech
        && simulatedSpoken.length > 0
        && allTerminalOnly;
      const speakFinal = isTerminalOnlyAfterSoloSpeech ? '' : rawSpeakFinal;
      if (speakFinal) {
        const normFinal = normalizeSpokenKey(speakFinal);
        const normJoined = normalizeSpokenKey(simulatedSpoken.join(' '));
        const alreadySpoken = normFinal === normJoined
          || simulatedSpoken.some(part => normalizeSpokenKey(part) === normFinal);
        if (!alreadySpoken) {
          simulatedSpoken.push(speakFinal);
          outwardSpeechByIndex.set(idx, speakFinal);
        }
      }
    }
  }

  let nextSyntheticBeatIndex = 0;
  const allocateBeatIndex = () => {
    const idx = Math.max(speechBeats.length, nextSyntheticBeatIndex);
    nextSyntheticBeatIndex = idx + 1;
    return idx;
  };

  const pendingExpressive: Array<{ index: number; kind: string }> = [];
  for (let idx = 0; idx < params.parsedToolCalls.length; idx++) {
    const entry = params.parsedToolCalls[idx]!;
    if (!entry.parsed.error && entry.toolName === 'control_posture_or_expression') {
      const kind = typeof entry.parsed.args.kind === 'string' ? entry.parsed.args.kind : '';
      if (kind === 'face_expression' || kind === 'posture' || kind === 'freestyle_gesture') {
        pendingExpressive.push({ index: idx, kind });
      }
    } else if (!entry.parsed.error && entry.toolName === 'move_body') {
      const mode = typeof entry.parsed.args.mode === 'string' ? entry.parsed.args.mode : '';
      if ((mode === 'walk' || mode === 'relative_turn' || mode === 'approach') && (speechBeats.length > 0 || runningLast)) {
        const moveBeatIndex = allocateBeatIndex();
        const moveUtteranceId = `${executionId}:step:${params.stepCount}:beat:${moveBeatIndex}`;
        coarticulationByIndex.set(idx, {
          utteranceId: moveUtteranceId,
          executionId,
          beatIndex: moveBeatIndex,
          ...(runningLast ? { afterUtteranceId: runningLast } : {}),
          syncOn: 'immediate',
          armTimeoutMs: 0,
          sustainFaceUntilSpeechEnd: false,
        });
        runningLast = moveUtteranceId;
      }
    }
    const beatText = outwardSpeechByIndex.get(idx);
    if (beatText !== undefined) {
      const beatIndex = allocateBeatIndex();
      const utteranceId = `${executionId}:step:${params.stepCount}:beat:${beatIndex}`;
      const afterUtteranceId = runningLast;
      const hasFaceInBeat = pendingExpressive.some(p => p.kind === 'face_expression');
      for (const exprItem of pendingExpressive) {
        coarticulationByIndex.set(exprItem.index, {
          utteranceId,
          executionId,
          beatIndex,
          ...(afterUtteranceId ? { afterUtteranceId } : {}),
          syncOn: params.speechDeliveryEnabled ? 'speech_onset' : 'immediate',
          armTimeoutMs: params.speechDeliveryEnabled ? 900 : 0,
          sustainFaceUntilSpeechEnd: params.speechDeliveryEnabled,
          ...(hasFaceInBeat && exprItem.kind !== 'face_expression' ? { hasExplicitFace: true } : {}),
        });
      }
      pendingExpressive.length = 0;
      speechBeats.push({
        text: beatText,
        utteranceId,
        executionId,
        beatIndex,
        ...(afterUtteranceId ? { afterUtteranceId } : {}),
      });
      speechUtteranceIdByIndex.set(idx, utteranceId);
      runningLast = utteranceId;
    }
  }

  if (pendingExpressive.length > 0 && (speechBeats.length > 0 || runningLast)) {
    const trailingBeatIndex = allocateBeatIndex();
    const trailingUtteranceId = `${executionId}:step:${params.stepCount}:beat:${trailingBeatIndex}`;
    const hasFaceInTrailing = pendingExpressive.some(p => p.kind === 'face_expression');
    for (const exprItem of pendingExpressive) {
      coarticulationByIndex.set(exprItem.index, {
        utteranceId: trailingUtteranceId,
        executionId,
        beatIndex: trailingBeatIndex,
        ...(runningLast ? { afterUtteranceId: runningLast } : {}),
        syncOn: 'immediate',
        armTimeoutMs: 0,
        sustainFaceUntilSpeechEnd: false,
        ...(hasFaceInTrailing && exprItem.kind !== 'face_expression' ? { hasExplicitFace: true } : {}),
      });
    }
    runningLast = trailingUtteranceId;
  }

  return {
    speechBeats,
    coarticulationByIndex,
    speechUtteranceIdByIndex,
    leadingAssistantSpeechText,
    lastConversationUtteranceId: runningLast,
  };
}
