import {
  applyRobotStatusToEnvironmentObservation,
  type EnvironmentObservation,
} from '@metahuman/core/environment-interface';
import { createCoalescedTaskRunner } from './async-control.js';
import { postJson, type BridgeConfig } from './core-transport.js';

const DIAGNOSTIC_TELEMETRY_INTERVAL_MS = 1_000;
const MAX_DIAGNOSTIC_EVENTS_PER_WINDOW = 20;

export interface DiagnosticEvent {
  timestamp: string;
  kind: string;
  bytes?: number;
  status?: string;
  message?: string;
}

export interface DiagnosticWindow {
  startedAt: number;
  inboundBytes: number;
  outboundBytes: number;
  inboundMessages: number;
  outboundMessages: number;
  imageFrames: number;
  imageBytes: number;
  audioUtterances: number;
  audioBytes: number;
  microphoneLevel?: number;
  robotId?: string;
  robotStatus?: Record<string, unknown>;
  transcriptionStatus?: string;
  transcript?: string;
  freestyleMovement?: {
    supported: boolean;
    enabled: boolean;
    available: boolean;
  };
  movementPlan?: {
    actionId?: string;
    sequence?: number;
    status: string;
    frameCount?: number;
    durationMs?: number;
    activeFrame?: number;
    message?: string;
    updatedAt: string;
  };
  events: DiagnosticEvent[];
}

export interface BridgeDiagnosticsParams {
  config: BridgeConfig;
  logPrefix: string;
  signal: AbortSignal;
  shutdownSignal: AbortSignal;
  getPendingAudioUtterances: () => number;
  getLatestObservation: () => EnvironmentObservation | undefined;
  setLatestObservation: (observation: EnvironmentObservation) => void;
}

export interface BridgeDiagnosticsController {
  window: DiagnosticWindow;
  getSessionId: () => string;
  setSessionId: (sessionId: string) => void;
  recordEvent: (event: DiagnosticEvent) => void;
  recordVisual: (observation: EnvironmentObservation) => void;
  recordFreestyleMovement: (observation: EnvironmentObservation) => void;
  handleTelemetryMessage: (message: Record<string, unknown>) => void;
  start: () => void;
  stop: () => void;
  flushFinal: () => Promise<void>;
}

export function createBridgeDiagnostics(params: BridgeDiagnosticsParams): BridgeDiagnosticsController {
  let diagnosticTimer: NodeJS.Timeout | undefined;
  let diagnosticSessionId = '';
  let observedTelemetryFlush: Promise<void> | undefined;
  const setSessionId = (sessionId: string) => { diagnosticSessionId = sessionId; };
  const window: DiagnosticWindow = {
    startedAt: Date.now(),
    inboundBytes: 0, outboundBytes: 0,
    inboundMessages: 0, outboundMessages: 0,
    imageFrames: 0, imageBytes: 0,
    audioUtterances: 0, audioBytes: 0,
    events: [],
  };

  const recordEvent = (event: DiagnosticEvent) => {
    window.events.push(event);
    if (window.events.length > MAX_DIAGNOSTIC_EVENTS_PER_WINDOW) {
      window.events.splice(0, window.events.length - MAX_DIAGNOSTIC_EVENTS_PER_WINDOW);
    }
  };

  let lastTelemetryError: string | undefined;
  let lastFlushedTelemetryState: string | undefined;
  let lastFlushedHadTraffic = false;
  const flushTelemetry = createCoalescedTaskRunner(async () => {
    if (!diagnosticSessionId || params.shutdownSignal.aborted) return;
    const now = Date.now();
    const intervalMs = Math.max(1, now - window.startedAt);
    const eventsToSend = window.events.slice();
    const counters = {
      inboundBytes: window.inboundBytes,
      outboundBytes: window.outboundBytes,
      inboundMessages: window.inboundMessages,
      outboundMessages: window.outboundMessages,
      imageFrames: window.imageFrames,
      imageBytes: window.imageBytes,
      audioUtterances: window.audioUtterances,
      audioBytes: window.audioBytes,
    };
    const hasCounterActivity = Object.values(counters).some(count => count > 0);
    const mutableStateFingerprint = JSON.stringify({
      sessionId: diagnosticSessionId,
      robotId: window.robotId,
      microphoneLevel: window.microphoneLevel,
      pendingAudioUtterances: params.getPendingAudioUtterances(),
      transcriptionStatus: window.transcriptionStatus,
      transcript: window.transcript,
      robotStatus: window.robotStatus,
      freestyleMovement: window.freestyleMovement,
      movementPlan: window.movementPlan,
    });
    if (
      !hasCounterActivity
      && eventsToSend.length === 0
      && !lastFlushedHadTraffic
      && mutableStateFingerprint === lastFlushedTelemetryState
    ) {
      window.startedAt = now;
      return;
    }
    await postJson(params.config, '/api/environment-bridge/telemetry', {
      sessionId: diagnosticSessionId,
      timestamp: new Date(now).toISOString(),
      intervalMs,
      robotId: window.robotId,
      ...counters,
      microphoneLevel: window.microphoneLevel,
      pendingAudioUtterances: params.getPendingAudioUtterances(),
      transcriptionStatus: window.transcriptionStatus,
      transcript: window.transcript,
      robotStatus: window.robotStatus,
      freestyleMovement: window.freestyleMovement,
      movementPlan: window.movementPlan,
      events: eventsToSend,
    }, AbortSignal.any([params.shutdownSignal, AbortSignal.timeout(4_000)]));
    lastTelemetryError = undefined;
    lastFlushedTelemetryState = mutableStateFingerprint;
    lastFlushedHadTraffic = hasCounterActivity;
    window.startedAt = now;
    window.inboundBytes -= counters.inboundBytes;
    window.outboundBytes -= counters.outboundBytes;
    window.inboundMessages -= counters.inboundMessages;
    window.outboundMessages -= counters.outboundMessages;
    window.imageFrames -= counters.imageFrames;
    window.imageBytes -= counters.imageBytes;
    window.audioUtterances -= counters.audioUtterances;
    window.audioBytes -= counters.audioBytes;
    if (eventsToSend.length > 0) {
      const sentEvents = new Set(eventsToSend);
      window.events = window.events.filter(event => !sentEvents.has(event));
    }
  });

  const recordVisual = (observation: EnvironmentObservation) => {
    const visual = observation.visual ?? observation.visuals?.[0];
    if (!visual) return;
    const metadataBytes = visual.metadata?.bytes;
    const bytes = typeof metadataBytes === 'number' && Number.isFinite(metadataBytes)
      ? Math.max(0, Math.floor(metadataBytes))
      : typeof visual.dataUrl === 'string'
        ? Math.max(0, Math.floor((visual.dataUrl.split(',')[1]?.length ?? 0) * 0.75))
        : 0;
    window.imageFrames += 1;
    window.imageBytes += bytes;
    recordEvent({
      timestamp: visual.timestamp || observation.timestamp,
      kind: 'image.frame',
      bytes,
      message: visual.id,
    });
  };

  const recordFreestyleMovement = (observation: EnvironmentObservation) => {
    const policy = observation.state?.freestyleMovement;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return;
    const value = policy as Record<string, unknown>;
    window.freestyleMovement = {
      supported: value.supported === true,
      enabled: value.enabled === true,
      available: value.available === true,
    };
  };

  const handleTelemetryMessage = (message: Record<string, unknown>) => {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const telemetry = message.telemetry;
    if (sessionId && telemetry && typeof telemetry === 'object') {
      setSessionId(sessionId);
      const value = telemetry as Record<string, unknown>;
      if (typeof value.robot_id === 'string') window.robotId = value.robot_id;
      if (value.kind === 'audio.level' && typeof value.level === 'number') {
        window.microphoneLevel = Math.max(0, Math.min(1, value.level));
      } else if (value.kind === 'robot.status') {
        window.robotStatus = window.robotStatus?.robot_id === value.robot_id
          && window.robotStatus?.epoch === value.epoch
          ? { ...window.robotStatus, ...value } : { ...value };
        const latestObservation = params.getLatestObservation();
        if (latestObservation) {
          params.setLatestObservation(applyRobotStatusToEnvironmentObservation(latestObservation, value));
        }
      } else if (value.kind === 'movement.plan') {
        const status = typeof value.status === 'string' ? value.status : 'unknown';
        window.movementPlan = {
          actionId: typeof value.actionId === 'string'
            ? value.actionId
            : window.movementPlan?.actionId,
          sequence: typeof value.sequence === 'number'
            ? value.sequence
            : window.movementPlan?.sequence,
          status,
          frameCount: typeof value.frameCount === 'number'
            ? value.frameCount
            : window.movementPlan?.frameCount,
          durationMs: typeof value.durationMs === 'number'
            ? value.durationMs
            : window.movementPlan?.durationMs,
          activeFrame: typeof value.activeFrame === 'number'
            ? value.activeFrame
            : window.movementPlan?.activeFrame,
          message: typeof value.message === 'string' ? value.message : undefined,
          updatedAt: typeof value.timestamp === 'string'
            ? value.timestamp
            : new Date().toISOString(),
        };
        recordEvent({
          timestamp: window.movementPlan.updatedAt,
          kind: 'movement.plan',
          status,
          message: `${window.movementPlan.actionId || 'unidentified'} frame=${window.movementPlan.activeFrame || 0}/${window.movementPlan.frameCount || 0}${window.movementPlan.message ? ` ${window.movementPlan.message}` : ''}`,
        });
      } else if (value.kind === 'movement.stop') {
        recordEvent({
          timestamp: typeof value.timestamp === 'string' ? value.timestamp : new Date().toISOString(),
          kind: 'movement.stop',
          status: typeof value.status === 'string' ? value.status : 'requested',
          message: typeof value.actionId === 'string' ? value.actionId : undefined,
        });
      }
    }
  };

  const start = () => {
    diagnosticTimer = setInterval(() => {
      const flush = flushTelemetry();
      if (flush === observedTelemetryFlush) return;
      observedTelemetryFlush = flush;
      void flush
        .catch(error => {
          const message = (error as Error).message;
          if (!params.signal.aborted && message !== lastTelemetryError) {
            lastTelemetryError = message;
            console.error(`${params.logPrefix} diagnostic telemetry failed: ${message}`);
          }
        })
        .finally(() => {
          if (observedTelemetryFlush === flush) observedTelemetryFlush = undefined;
        });
    }, DIAGNOSTIC_TELEMETRY_INTERVAL_MS);
    diagnosticTimer.unref?.();
  };

  const flushFinal = async () => {
    if (params.shutdownSignal.aborted) return;
    const finalTelemetryFlush = flushTelemetry();
    const finalTelemetryAlreadyObserved = finalTelemetryFlush === observedTelemetryFlush;
    await finalTelemetryFlush.catch(error => {
      const message = (error as Error).message;
      if (!finalTelemetryAlreadyObserved && !params.shutdownSignal.aborted && message !== lastTelemetryError) {
        lastTelemetryError = message;
        console.error(`${params.logPrefix} final diagnostic telemetry failed: ${message}`);
      }
    });
  };

  return {
    window,
    getSessionId: () => diagnosticSessionId,
    setSessionId,
    recordEvent,
    recordVisual,
    recordFreestyleMovement,
    handleTelemetryMessage,
    start,
    stop: () => { if (diagnosticTimer) clearInterval(diagnosticTimer); },
    flushFinal,
  };
}
