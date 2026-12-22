/**
 * Factual Browser-TTS Playback State Owner
 *
 * Tracks active and recent Web Audio playback windows per authenticated user
 * so Core and Environment Bridge can:
 *   1. Notify Body Control (`environment.external_speech`) on playback start/end.
 *   2. Suppress robot-microphone utterances captured wholly within an active
 *      browser-TTS playback window (+ acoustic reverb tail) while preserving
 *      genuine human barge-in extending meaningfully outside that window.
 */

import type { EnvironmentObservation } from '../environment-interface/types.js';

export const LOCAL_TTS_ECHO_REVERB_TAIL_MS = 650;
export const LOCAL_TTS_PRESTART_TOLERANCE_MS = 250;
export const LOCAL_TTS_BARGE_IN_LEAD_MS = 350;
export const LOCAL_TTS_BARGE_IN_EXTENSION_MS = 900;
export const LOCAL_TTS_ACTIVE_MAX_LEASE_MS = 90_000;
export const LOCAL_TTS_INTERVAL_RETENTION_MS = 120_000;
const MAX_RECENT_INTERVALS = 24;

export interface LocalTTSPlaybackInterval {
  startedAtMs: number;
  endedAtMs: number;
  requestId?: string;
}

export interface LocalTTSPlaybackSnapshot {
  active: boolean;
  startedAtMs: number | null;
  lastEndedAtMs: number | null;
  requestId?: string;
  utteranceId?: string;
  executionId?: string;
  recentIntervals: LocalTTSPlaybackInterval[];
}

export interface LocalTTSPlaybackTransition {
  username: string;
  active: boolean;
  source: 'browser-tts';
  timestamp: string;
  durationMs?: number;
  requestId?: string;
  utteranceId?: string;
  executionId?: string;
}

export interface LocalTTSUtteranceCorrelation {
  utteranceId: string;
  executionId?: string;
  beatIndex?: number;
}

const MAX_UTTERANCE_CORRELATIONS = 256;
const utteranceCorrelationByRequestId = new Map<string, LocalTTSUtteranceCorrelation>();

export function registerLocalTTSUtteranceCorrelation(
  requestId: string,
  correlation: LocalTTSUtteranceCorrelation,
): void {
  const cleanReq = typeof requestId === 'string' ? requestId.trim() : '';
  const cleanUtt = typeof correlation?.utteranceId === 'string' ? correlation.utteranceId.trim() : '';
  if (!cleanReq || !cleanUtt) return;
  utteranceCorrelationByRequestId.delete(cleanReq);
  utteranceCorrelationByRequestId.set(cleanReq, {
    utteranceId: cleanUtt,
    ...(typeof correlation.executionId === 'string' && correlation.executionId.trim()
      ? { executionId: correlation.executionId.trim() }
      : {}),
    ...(typeof correlation.beatIndex === 'number' ? { beatIndex: correlation.beatIndex } : {}),
  });
  while (utteranceCorrelationByRequestId.size > MAX_UTTERANCE_CORRELATIONS) {
    const oldest = utteranceCorrelationByRequestId.keys().next().value;
    if (typeof oldest !== 'string') break;
    utteranceCorrelationByRequestId.delete(oldest);
  }
}

export function resolveLocalTTSUtteranceCorrelation(
  requestId: string | undefined,
): LocalTTSUtteranceCorrelation | undefined {
  if (typeof requestId !== 'string' || !requestId.trim()) return undefined;
  return utteranceCorrelationByRequestId.get(requestId.trim());
}

interface UserPlaybackState {
  active: boolean;
  startedAtMs: number | null;
  lastEndedAtMs: number | null;
  requestId?: string;
  recentIntervals: LocalTTSPlaybackInterval[];
}

const playbackByUser = new Map<string, UserPlaybackState>();
const transitionListeners = new Set<(transition: LocalTTSPlaybackTransition) => void>();

function normalizeUsername(username: unknown): string {
  if (typeof username !== 'string') return '';
  const trimmed = username.trim();
  if (!trimmed || trimmed === 'anonymous' || trimmed === 'guest') return '';
  return trimmed;
}

function parseTimestampMs(raw: string | number | undefined, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function getOrCreateState(username: string): UserPlaybackState {
  let entry = playbackByUser.get(username);
  if (!entry) {
    entry = {
      active: false,
      startedAtMs: null,
      lastEndedAtMs: null,
      recentIntervals: [],
    };
    playbackByUser.set(username, entry);
  }
  return entry;
}

function pruneAndExpireState(state: UserPlaybackState, nowMs: number): void {
  if (
    state.active
    && state.startedAtMs !== null
    && nowMs - state.startedAtMs > LOCAL_TTS_ACTIVE_MAX_LEASE_MS
  ) {
    const expiredEndMs = state.startedAtMs + LOCAL_TTS_ACTIVE_MAX_LEASE_MS;
    state.recentIntervals.push({
      startedAtMs: state.startedAtMs,
      endedAtMs: expiredEndMs,
      ...(state.requestId ? { requestId: state.requestId } : {}),
    });
    state.active = false;
    state.startedAtMs = null;
    state.lastEndedAtMs = expiredEndMs;
    state.requestId = undefined;
  }
  const cutoffMs = nowMs - LOCAL_TTS_INTERVAL_RETENTION_MS;
  state.recentIntervals = state.recentIntervals
    .filter(interval => interval.endedAtMs >= cutoffMs)
    .slice(-MAX_RECENT_INTERVALS);
}

function emitTransition(transition: LocalTTSPlaybackTransition): void {
  for (const listener of transitionListeners) {
    try {
      listener(transition);
    } catch {
      // Listener errors must never disrupt TTS delivery.
    }
  }
}

export function subscribeLocalTTSPlaybackState(
  listener: (transition: LocalTTSPlaybackTransition) => void,
): () => void {
  transitionListeners.add(listener);
  return () => {
    transitionListeners.delete(listener);
  };
}

export function reportLocalTTSPlaybackState(
  username: string,
  update: {
    active: boolean;
    timestamp?: string | number;
    requestId?: string;
  },
  nowMs = Date.now(),
): LocalTTSPlaybackSnapshot | null {
  const user = normalizeUsername(username);
  if (!user) return null;
  const state = getOrCreateState(user);
  pruneAndExpireState(state, nowMs);
  const eventMs = Math.min(nowMs + 250, parseTimestampMs(update.timestamp, nowMs));
  const reqId = typeof update.requestId === 'string' && update.requestId.trim()
    ? update.requestId.trim()
    : undefined;

  if (update.active) {
    const wasActive = state.active;
    const prevReqId = state.requestId;
    const switchedRequest = Boolean(wasActive && reqId && prevReqId && reqId !== prevReqId);
    if (switchedRequest && state.startedAtMs !== null) {
      const prevEndedMs = Math.max(state.startedAtMs, eventMs);
      state.recentIntervals.push({
        startedAtMs: state.startedAtMs,
        endedAtMs: prevEndedMs,
        ...(prevReqId ? { requestId: prevReqId } : {}),
      });
      state.recentIntervals = state.recentIntervals.slice(-MAX_RECENT_INTERVALS);
      state.startedAtMs = eventMs;
    } else if (!wasActive || state.startedAtMs === null) {
      state.active = true;
      state.startedAtMs = eventMs;
    }
    if (reqId) state.requestId = reqId;
    if (!wasActive || switchedRequest) {
      const corr = resolveLocalTTSUtteranceCorrelation(state.requestId);
      emitTransition({
        username: user,
        active: true,
        source: 'browser-tts',
        timestamp: new Date(eventMs).toISOString(),
        ...(state.requestId ? { requestId: state.requestId } : {}),
        ...(corr?.utteranceId ? { utteranceId: corr.utteranceId } : {}),
        ...(corr?.executionId ? { executionId: corr.executionId } : {}),
      });
    }
  } else if (state.active) {
    if (reqId && state.requestId && reqId !== state.requestId) {
      return getLocalTTSPlaybackSnapshot(user, nowMs);
    }
    const startedAtMs = state.startedAtMs ?? eventMs;
    const endedAtMs = Math.max(startedAtMs, eventMs);
    const closedReqId = reqId ?? state.requestId;
    const corr = resolveLocalTTSUtteranceCorrelation(closedReqId);
    state.recentIntervals.push({
      startedAtMs,
      endedAtMs,
      ...(closedReqId ? { requestId: closedReqId } : {}),
    });
    state.recentIntervals = state.recentIntervals.slice(-MAX_RECENT_INTERVALS);
    state.active = false;
    state.startedAtMs = null;
    state.lastEndedAtMs = endedAtMs;
    state.requestId = undefined;
    emitTransition({
      username: user,
      active: false,
      source: 'browser-tts',
      timestamp: new Date(endedAtMs).toISOString(),
      durationMs: Math.max(0, Math.round(endedAtMs - startedAtMs)),
      ...(closedReqId ? { requestId: closedReqId } : {}),
      ...(corr?.utteranceId ? { utteranceId: corr.utteranceId } : {}),
      ...(corr?.executionId ? { executionId: corr.executionId } : {}),
    });
  }

  return getLocalTTSPlaybackSnapshot(user, nowMs);
}

export function clearLocalTTSPlaybackOnInterruption(
  username: string,
  nowMs = Date.now(),
): void {
  const user = normalizeUsername(username);
  if (!user) return;
  const state = playbackByUser.get(user);
  if (!state) return;
  pruneAndExpireState(state, nowMs);
  if (!state.active) return;
  reportLocalTTSPlaybackState(user, { active: false, timestamp: nowMs }, nowMs);
}

export function getLocalTTSPlaybackSnapshot(
  username: string,
  nowMs = Date.now(),
): LocalTTSPlaybackSnapshot {
  const user = normalizeUsername(username);
  if (!user) {
    return { active: false, startedAtMs: null, lastEndedAtMs: null, recentIntervals: [] };
  }
  const state = playbackByUser.get(user);
  if (!state) {
    return { active: false, startedAtMs: null, lastEndedAtMs: null, recentIntervals: [] };
  }
  pruneAndExpireState(state, nowMs);
  const corr = resolveLocalTTSUtteranceCorrelation(state.requestId);
  return {
    active: state.active,
    startedAtMs: state.startedAtMs,
    lastEndedAtMs: state.lastEndedAtMs,
    ...(state.requestId ? { requestId: state.requestId } : {}),
    ...(corr?.utteranceId ? { utteranceId: corr.utteranceId } : {}),
    ...(corr?.executionId ? { executionId: corr.executionId } : {}),
    recentIntervals: [...state.recentIntervals],
  };
}

function extractRobotMicUtteranceWindow(
  observation: EnvironmentObservation,
  nowMs: number,
): { startedAtMs: number; endedAtMs: number } | null {
  const isAudioPerception = observation.metadata?.perceptionEvent === 'audio_utterance';
  const micTextEvent = observation.text?.find(
    event => event.source === 'player' && Boolean(event.text?.trim()) && (isAudioPerception || event.channel === 'microphone'),
  );
  if (!micTextEvent) return null;

  const stateAudio = observation.state?.lastAudioUtterance && typeof observation.state.lastAudioUtterance === 'object'
    ? observation.state.lastAudioUtterance as Record<string, unknown>
    : null;
  const textMeta = micTextEvent.metadata && typeof micTextEvent.metadata === 'object'
    ? micTextEvent.metadata as Record<string, unknown>
    : null;
  const rawStart = stateAudio?.startedAt ?? textMeta?.startedAt;
  const rawEnd = stateAudio?.endedAt ?? textMeta?.endedAt;
  const rawDuration = stateAudio?.durationMs ?? textMeta?.durationMs;

  const parsedStart = typeof rawStart === 'string' ? Date.parse(rawStart) : NaN;
  const parsedEnd = typeof rawEnd === 'string' ? Date.parse(rawEnd) : NaN;
  if (Number.isFinite(parsedStart) && Number.isFinite(parsedEnd) && parsedEnd >= parsedStart) {
    return { startedAtMs: parsedStart, endedAtMs: parsedEnd };
  }

  const obsTs = Date.parse(micTextEvent.timestamp || observation.timestamp);
  const effectiveEnd = Number.isFinite(parsedEnd)
    ? parsedEnd
    : (Number.isFinite(obsTs) ? obsTs : nowMs);
  const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration
    : 1_500;
  const effectiveStart = Number.isFinite(parsedStart)
    ? parsedStart
    : effectiveEnd - durationMs;
  return {
    startedAtMs: Math.min(effectiveStart, effectiveEnd),
    endedAtMs: effectiveEnd,
  };
}

function isWindowCoveredByPlayback(
  uttStartMs: number,
  uttEndMs: number,
  playStartMs: number,
  playEndMs: number,
  isStillPlaying: boolean,
): boolean {
  // Genuine human speech starting meaningfully before browser playback began is not echo.
  if (uttStartMs < playStartMs - LOCAL_TTS_BARGE_IN_LEAD_MS) {
    return false;
  }
  const echoStartMs = playStartMs - LOCAL_TTS_PRESTART_TOLERANCE_MS;
  const echoEndMs = isStillPlaying
    ? Math.max(playEndMs, uttEndMs)
    : playEndMs + LOCAL_TTS_ECHO_REVERB_TAIL_MS;

  if (uttEndMs < echoStartMs || uttStartMs > echoEndMs) {
    return false;
  }
  // Captured wholly within active playback (+ acoustic reverb tail).
  if (uttStartMs >= echoStartMs && uttEndMs <= echoEndMs) {
    return true;
  }
  // Genuine barge-in continues speaking meaningfully beyond playback end + reverb tail.
  const extensionBeyondTailMs = uttEndMs - echoEndMs;
  if (extensionBeyondTailMs >= LOCAL_TTS_BARGE_IN_EXTENSION_MS) {
    return false;
  }
  const uttDurationMs = Math.max(1, uttEndMs - uttStartMs);
  const overlapMs = Math.max(0, Math.min(uttEndMs, echoEndMs) - Math.max(uttStartMs, echoStartMs));
  return overlapMs / uttDurationMs >= 0.65;
}

export function isRobotUtteranceEchoingLocalTTS(
  username: string,
  observation: EnvironmentObservation,
  nowMs = Date.now(),
): boolean {
  const snapshot = getLocalTTSPlaybackSnapshot(username, nowMs);
  if (!snapshot.active && snapshot.recentIntervals.length === 0) {
    return false;
  }
  const window = extractRobotMicUtteranceWindow(observation, nowMs);
  if (!window) return false;

  if (snapshot.active && snapshot.startedAtMs !== null) {
    if (isWindowCoveredByPlayback(window.startedAtMs, window.endedAtMs, snapshot.startedAtMs, nowMs, true)) {
      return true;
    }
  }
  for (const interval of snapshot.recentIntervals) {
    if (isWindowCoveredByPlayback(window.startedAtMs, window.endedAtMs, interval.startedAtMs, interval.endedAtMs, false)) {
      return true;
    }
  }
  return false;
}

export function resetLocalTTSPlaybackStateForTests(): void {
  playbackByUser.clear();
}
