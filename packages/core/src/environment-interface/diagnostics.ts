import type { EnvironmentObservation, EnvironmentVisualFrame } from './types.js';

const MAX_DIAGNOSTIC_EVENTS = 40;
const MAX_DIAGNOSTIC_SESSIONS = 32;
const MAX_IMAGE_BYTES = 256 * 1024;
const MAX_AUDIO_BYTES = 512 * 1024;

export interface EnvironmentBridgeDiagnosticEvent {
  timestamp: string;
  kind: string;
  bytes?: number;
  status?: string;
  message?: string;
}

export interface EnvironmentBridgeTransportDiagnostics {
  inboundBytes: number;
  outboundBytes: number;
  inboundMessages: number;
  outboundMessages: number;
  inboundBytesPerSecond: number;
  outboundBytesPerSecond: number;
}

export interface EnvironmentBridgeMediaDiagnostics {
  imageFrames: number;
  imageBytes: number;
  audioUtterances: number;
  audioBytes: number;
}

export interface EnvironmentBridgeDiagnosticImage {
  id: string;
  timestamp: string;
  mimeType: string;
  bytes: number;
  available: boolean;
}

export interface EnvironmentBridgeDiagnosticAudio {
  utteranceId: string;
  timestamp: string;
  bytes: number;
  durationMs?: number;
  wakeTriggered?: boolean;
  truncated?: boolean;
  available: boolean;
}

export interface EnvironmentBridgeDiagnosticsSession {
  sessionId: string;
  robotId?: string;
  updatedAt: string;
  transport: EnvironmentBridgeTransportDiagnostics;
  media: EnvironmentBridgeMediaDiagnostics;
  microphoneLevel: number;
  pendingAudioUtterances: number;
  lastTranscriptionStatus?: string;
  lastTranscript?: string;
  robotStatus?: Record<string, unknown>;
  recognition?: { reportedAt: string; observedAt: string; robotId: string; epoch: number; gatewayInstance: string; processing: Record<string, number | null> };
  freestyleMovement?: EnvironmentBridgeFreestyleMovementDiagnostics;
  movementPlan?: EnvironmentBridgeMovementPlanDiagnostics;
  latestImage?: EnvironmentBridgeDiagnosticImage;
  latestAudio?: EnvironmentBridgeDiagnosticAudio;
  recentEvents: EnvironmentBridgeDiagnosticEvent[];
}

export interface EnvironmentBridgeFreestyleMovementDiagnostics {
  supported: boolean;
  enabled: boolean;
  available: boolean;
}

export interface EnvironmentBridgeMovementPlanDiagnostics {
  actionId?: string;
  sequence?: number;
  status: string;
  frameCount?: number;
  durationMs?: number;
  activeFrame?: number;
  message?: string;
  updatedAt: string;
}

export interface EnvironmentBodyConnection {
  endpoint: string;
  sessionId?: string;
  gatewayInstance?: string;
  robotId?: string;
  adapterConnected: boolean;
  connected: boolean;
  active: boolean;
  ready?: boolean;
  error?: string;
  discovered?: boolean;
}

let connections: EnvironmentBodyConnection[] = [];

export function recordEnvironmentBodyConnections(value: unknown): EnvironmentBridgeDiagnosticsSnapshot {
  if (!Array.isArray(value) || value.some(item => !item || typeof item.endpoint !== 'string'
    || typeof item.connected !== 'boolean' || typeof item.active !== 'boolean')) {
    throw new Error('Invalid bridge connection availability');
  }
  const previous = connections;
  const next: EnvironmentBodyConnection[] = value.map(item => ({ endpoint: item.endpoint, adapterConnected: item.adapterConnected === true,
    connected: item.connected, active: item.active, ready: item.ready === true,
    ...(item.discovered === true ? { discovered: true } : {}),
    ...Object.fromEntries(['sessionId', 'gatewayInstance', 'robotId', 'error']
      .filter(key => typeof item[key] === 'string').map(key => [key, item[key]])) }));
  const activeSessionIds = new Set(
    next
      .filter(item => (item.connected || item.adapterConnected) && typeof item.sessionId === 'string' && item.sessionId.trim())
      .map(item => item.sessionId!.trim()),
  );
  const nextByEndpoint = new Map(next.map(item => [item.endpoint, item]));
  const replacedSessionIds = new Set<string>();
  const staleSessionIds = new Set<string>();
  for (const prior of previous) {
    const priorId = prior.sessionId?.trim();
    if (!priorId || activeSessionIds.has(priorId)) continue;
    const replacement = nextByEndpoint.get(prior.endpoint);
    if (replacement && replacement.sessionId?.trim() && replacement.sessionId.trim() !== priorId) {
      replacedSessionIds.add(priorId);
    } else if (!replacement || (!replacement.connected && !replacement.adapterConnected)) {
      staleSessionIds.add(priorId);
    }
  }
  for (const current of next) {
    const currentId = current.sessionId?.trim();
    if (currentId && !current.connected && !current.adapterConnected && !activeSessionIds.has(currentId)) {
      staleSessionIds.add(currentId);
    }
  }
  connections = next;
  for (const sessionId of replacedSessionIds) {
    media.delete(sessionId);
    sessions.delete(sessionId);
  }
  for (const sessionId of staleSessionIds) {
    clearDiagnosticMediaWithoutNotify(sessionId);
  }
  notify();
  return getEnvironmentBridgeDiagnosticsSnapshot();
}

export interface EnvironmentBridgeDiagnosticsSnapshot {
  connections?: EnvironmentBodyConnection[];
  updatedAt: string;
  sessions: EnvironmentBridgeDiagnosticsSession[];
}

export interface EnvironmentBridgeTelemetryUpdate {
  sessionId: string;
  timestamp?: string;
  robotId?: string;
  intervalMs?: number;
  inboundBytes?: number;
  outboundBytes?: number;
  inboundMessages?: number;
  outboundMessages?: number;
  imageFrames?: number;
  imageBytes?: number;
  audioUtterances?: number;
  audioBytes?: number;
  microphoneLevel?: number;
  pendingAudioUtterances?: number;
  transcriptionStatus?: string;
  transcript?: string;
  robotStatus?: Record<string, unknown>;
  recognition?: { reportedAt: string; observedAt: string; robotId: string; epoch: number; gatewayInstance: string; processing: Record<string, number | null> };
  freestyleMovement?: EnvironmentBridgeFreestyleMovementDiagnostics;
  movementPlan?: EnvironmentBridgeMovementPlanDiagnostics;
  events?: EnvironmentBridgeDiagnosticEvent[];
}

interface DiagnosticMedia {
  image?: { mimeType: string; data: Buffer };
  audio?: Buffer;
}

const sessions = new Map<string, EnvironmentBridgeDiagnosticsSession>();
const media = new Map<string, DiagnosticMedia>();
const subscribers = new Set<() => void>();

function touchDiagnosticSession(
  sessionId: string,
  next: EnvironmentBridgeDiagnosticsSession,
): void {
  sessions.delete(sessionId);
  sessions.set(sessionId, next);
  while (sessions.size > MAX_DIAGNOSTIC_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey === undefined) break;
    sessions.delete(oldestKey);
    media.delete(oldestKey);
  }
}

function setDiagnosticMedia(
  sessionId: string,
  nextMedia: DiagnosticMedia,
): void {
  media.delete(sessionId);
  media.set(sessionId, nextMedia);
  while (media.size > MAX_DIAGNOSTIC_SESSIONS) {
    const oldestKey = media.keys().next().value;
    if (oldestKey === undefined) break;
    media.delete(oldestKey);
    const current = sessions.get(oldestKey);
    if (current && (current.latestImage?.available || current.latestAudio?.available)) {
      sessions.set(oldestKey, {
        ...current,
        ...(current.latestImage ? { latestImage: { ...current.latestImage, available: false } } : {}),
        ...(current.latestAudio ? { latestAudio: { ...current.latestAudio, available: false } } : {}),
      });
    }
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function boundedInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  return Math.min(maximum, Math.floor(finiteNonNegative(value)));
}

function emptySession(sessionId: string, timestamp: string): EnvironmentBridgeDiagnosticsSession {
  return {
    sessionId,
    updatedAt: timestamp,
    transport: {
      inboundBytes: 0,
      outboundBytes: 0,
      inboundMessages: 0,
      outboundMessages: 0,
      inboundBytesPerSecond: 0,
      outboundBytesPerSecond: 0,
    },
    media: {
      imageFrames: 0,
      imageBytes: 0,
      audioUtterances: 0,
      audioBytes: 0,
    },
    microphoneLevel: 0,
    pendingAudioUtterances: 0,
    recentEvents: [],
  };
}

function notify(): void {
  for (const subscriber of subscribers) {
    try {
      subscriber();
    } catch {}
  }
}

function boundedEvents(
  existing: EnvironmentBridgeDiagnosticEvent[],
  incoming: EnvironmentBridgeDiagnosticEvent[] | undefined,
): EnvironmentBridgeDiagnosticEvent[] {
  const normalized = (incoming ?? []).flatMap(event => {
    if (!event || typeof event.kind !== 'string' || !event.kind.trim()) return [];
    return [{
      timestamp: typeof event.timestamp === 'string' ? event.timestamp : nowIso(),
      kind: event.kind.trim(),
      bytes: boundedInteger(event.bytes) || undefined,
      status: typeof event.status === 'string' ? event.status : undefined,
      message: typeof event.message === 'string'
        ? event.message
        : undefined,
    }];
  });
  return [...existing, ...normalized].slice(-MAX_DIAGNOSTIC_EVENTS);
}

export function recordEnvironmentBridgeTelemetry(
  update: EnvironmentBridgeTelemetryUpdate,
): EnvironmentBridgeDiagnosticsSnapshot {
  const sessionId = update.sessionId.trim();
  if (!sessionId) throw new Error('Environment bridge telemetry requires a sessionId');
  const timestamp = typeof update.timestamp === 'string' ? update.timestamp : nowIso();
  const current = sessions.get(sessionId) ?? emptySession(sessionId, timestamp);
  const intervalMs = Math.max(1, boundedInteger(update.intervalMs));
  const inboundBytes = boundedInteger(update.inboundBytes);
  const outboundBytes = boundedInteger(update.outboundBytes);
  const microphoneLevel = update.microphoneLevel === undefined
    ? current.microphoneLevel
    : Math.max(0, Math.min(1, finiteNonNegative(update.microphoneLevel)));

  const next: EnvironmentBridgeDiagnosticsSession = {
    ...current,
    robotId: typeof update.robotId === 'string' && update.robotId.trim()
      ? update.robotId.trim()
      : current.robotId,
    updatedAt: timestamp,
    transport: {
      inboundBytes: current.transport.inboundBytes + inboundBytes,
      outboundBytes: current.transport.outboundBytes + outboundBytes,
      inboundMessages: current.transport.inboundMessages + boundedInteger(update.inboundMessages),
      outboundMessages: current.transport.outboundMessages + boundedInteger(update.outboundMessages),
      inboundBytesPerSecond: update.inboundBytes === undefined
        ? current.transport.inboundBytesPerSecond
        : Math.round((inboundBytes * 1000) / intervalMs),
      outboundBytesPerSecond: update.outboundBytes === undefined
        ? current.transport.outboundBytesPerSecond
        : Math.round((outboundBytes * 1000) / intervalMs),
    },
    media: {
      imageFrames: current.media.imageFrames + boundedInteger(update.imageFrames),
      imageBytes: current.media.imageBytes + boundedInteger(update.imageBytes),
      audioUtterances: current.media.audioUtterances + boundedInteger(update.audioUtterances),
      audioBytes: current.media.audioBytes + boundedInteger(update.audioBytes),
    },
    microphoneLevel,
    pendingAudioUtterances: update.pendingAudioUtterances === undefined
      ? current.pendingAudioUtterances
      : boundedInteger(update.pendingAudioUtterances),
    lastTranscriptionStatus: typeof update.transcriptionStatus === 'string'
      ? update.transcriptionStatus
      : current.lastTranscriptionStatus,
    lastTranscript: typeof update.transcript === 'string'
      ? update.transcript
      : current.lastTranscript,
    recognition: update.recognition ?? current.recognition,
    robotStatus: update.robotStatus && typeof update.robotStatus === 'object'
      ? { ...update.robotStatus }
      : current.robotStatus,
    freestyleMovement: update.freestyleMovement && typeof update.freestyleMovement === 'object'
      ? {
          supported: update.freestyleMovement.supported === true,
          enabled: update.freestyleMovement.enabled === true,
          available: update.freestyleMovement.available === true,
        }
      : current.freestyleMovement,
    movementPlan: update.movementPlan && typeof update.movementPlan === 'object'
      ? {
          actionId: typeof update.movementPlan.actionId === 'string'
            ? update.movementPlan.actionId
            : current.movementPlan?.actionId,
          sequence: update.movementPlan.sequence === undefined
            ? current.movementPlan?.sequence
            : boundedInteger(update.movementPlan.sequence),
          status: typeof update.movementPlan.status === 'string'
            ? update.movementPlan.status
            : current.movementPlan?.status || 'unknown',
          frameCount: update.movementPlan.frameCount === undefined
            ? current.movementPlan?.frameCount
            : boundedInteger(update.movementPlan.frameCount),
          durationMs: update.movementPlan.durationMs === undefined
            ? current.movementPlan?.durationMs
            : boundedInteger(update.movementPlan.durationMs),
          activeFrame: update.movementPlan.activeFrame === undefined
            ? current.movementPlan?.activeFrame
            : boundedInteger(update.movementPlan.activeFrame),
          message: typeof update.movementPlan.message === 'string'
            ? update.movementPlan.message
            : undefined,
          updatedAt: typeof update.movementPlan.updatedAt === 'string'
            ? update.movementPlan.updatedAt
            : timestamp,
        }
      : current.movementPlan,
    recentEvents: boundedEvents(current.recentEvents, update.events),
  };
  touchDiagnosticSession(sessionId, next);
  notify();
  return getEnvironmentBridgeDiagnosticsSnapshot();
}

function visualData(visual: EnvironmentVisualFrame): { mimeType: string; data: Buffer } | undefined {
  if (typeof visual.dataUrl !== 'string') return undefined;
  const match = visual.dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return undefined;
  const data = Buffer.from(match[2]!, 'base64');
  if (data.length < 4 || data.length > MAX_IMAGE_BYTES) return undefined;
  return { mimeType: match[1]!, data };
}

export function recordEnvironmentBridgeDiagnosticObservation(
  observation: EnvironmentObservation,
): void {
  const visual = observation.visual ?? observation.visuals?.[0];
  if (!visual) return;
  const decoded = visualData(visual);
  if (!decoded) return;
  const timestamp = visual.timestamp || observation.timestamp || nowIso();
  const current = sessions.get(observation.sessionId)
    ?? emptySession(observation.sessionId, timestamp);
  setDiagnosticMedia(observation.sessionId, {
    ...media.get(observation.sessionId),
    image: decoded,
  });
  touchDiagnosticSession(observation.sessionId, {
    ...current,
    updatedAt: timestamp,
    latestImage: {
      id: visual.id,
      timestamp,
      mimeType: decoded.mimeType,
      bytes: decoded.data.length,
      available: true,
    },
  });
  notify();
}

export function storeEnvironmentBridgeDiagnosticAudio(
  sessionId: string,
  utteranceId: string,
  audio: Buffer,
  metadata: {
    timestamp?: string;
    durationMs?: number;
    wakeTriggered?: boolean;
    truncated?: boolean;
  } = {},
): EnvironmentBridgeDiagnosticAudio {
  if (!sessionId.trim() || !utteranceId.trim()) {
    throw new Error('Diagnostic audio requires session and utterance identifiers');
  }
  if (
    audio.length < 44
    || audio.length > MAX_AUDIO_BYTES
    || audio.toString('ascii', 0, 4) !== 'RIFF'
    || audio.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Diagnostic audio must be a bounded WAV file');
  }
  const timestamp = metadata.timestamp ?? nowIso();
  const current = sessions.get(sessionId) ?? emptySession(sessionId, timestamp);
  const latestAudio: EnvironmentBridgeDiagnosticAudio = {
    utteranceId: utteranceId,
    timestamp,
    bytes: audio.length,
    durationMs: metadata.durationMs === undefined
      ? undefined
      : boundedInteger(metadata.durationMs),
    wakeTriggered: metadata.wakeTriggered,
    truncated: metadata.truncated,
    available: true,
  };
  setDiagnosticMedia(sessionId, { ...media.get(sessionId), audio: Buffer.from(audio) });
  touchDiagnosticSession(sessionId, { ...current, updatedAt: timestamp, latestAudio });
  notify();
  return latestAudio;
}

function clearDiagnosticMediaWithoutNotify(sessionId: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  let changed = media.delete(trimmed);
  const current = sessions.get(trimmed);
  if (current && (current.latestImage?.available || current.latestAudio?.available)) {
    sessions.set(trimmed, {
      ...current,
      ...(current.latestImage ? { latestImage: { ...current.latestImage, available: false } } : {}),
      ...(current.latestAudio ? { latestAudio: { ...current.latestAudio, available: false } } : {}),
    });
    changed = true;
  }
  return changed;
}

export function clearEnvironmentBridgeDiagnosticMedia(sessionId: string): void {
  if (clearDiagnosticMediaWithoutNotify(sessionId)) {
    notify();
  }
}

export function evictEnvironmentBridgeDiagnosticSession(sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed) return;
  const removedMedia = media.delete(trimmed);
  const removedSession = sessions.delete(trimmed);
  if (removedMedia || removedSession) {
    notify();
  }
}

export function getEnvironmentBridgeDiagnosticMedia(
  sessionId: string,
  kind: 'image' | 'audio',
): { data: Buffer; contentType: string } | undefined {
  const item = media.get(sessionId);
  if (kind === 'image' && item?.image) {
    return { data: Buffer.from(item.image.data), contentType: item.image.mimeType };
  }
  if (kind === 'audio' && item?.audio) {
    return { data: Buffer.from(item.audio), contentType: 'audio/wav' };
  }
  return undefined;
}

export function getEnvironmentBridgeDiagnosticsSnapshot(): EnvironmentBridgeDiagnosticsSnapshot {
  const values = [...sessions.values()]
    .map(session => ({
      ...session,
      transport: { ...session.transport },
      media: { ...session.media },
      robotStatus: session.robotStatus ? { ...session.robotStatus } : undefined,
      freestyleMovement: session.freestyleMovement ? { ...session.freestyleMovement } : undefined,
      movementPlan: session.movementPlan ? { ...session.movementPlan } : undefined,
      latestImage: session.latestImage ? { ...session.latestImage } : undefined,
      latestAudio: session.latestAudio ? { ...session.latestAudio } : undefined,
      recentEvents: session.recentEvents.map(event => ({ ...event })),
    }))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { updatedAt: values[0]?.updatedAt ?? nowIso(), sessions: values, connections: connections.map(value => ({ ...value })) };
}

export function subscribeEnvironmentBridgeDiagnostics(callback: () => void): () => void {
  subscribers.add(callback);
  return () => subscribers.delete(callback);
}

export function resetEnvironmentBridgeDiagnosticsForTests(): void {
  connections = [];
  sessions.clear();
  media.clear();
  subscribers.clear();
}
