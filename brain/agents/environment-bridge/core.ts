import fs from 'node:fs';
import { attachSocketHeartbeat, runBodyConnection } from './connections.js';
import path from 'node:path';
import WebSocket, { type RawData } from 'ws';
import {
  acquireLock,
  claimRobotSpeech,
  transcribeAudio,
} from '@metahuman/core';
import {
  applyRobotStatusToEnvironmentObservation,
  environmentActionHasEnded,
  mergeEnvironmentActionTiming,
  normalizeEnvironmentPerception,
  type EnvironmentFeedback,
  type EnvironmentObservation,
} from '@metahuman/core/environment-interface';
import { ROOT } from '@metahuman/core/paths';
import {
  parseAudioUtteranceMessage,
  transcribeAudioUtterance,
  type AudioUtteranceMetadata,
  type ParsedAudioUtterance,
} from './audio-transport.js';
import {
  createCoalescedTaskRunner,
  createSerialTaskQueue,
  type SerialTaskQueue,
} from './async-control.js';
import { attachCorrelatedFeedback } from './feedback-correlation.js';
import { encodeRobotSpeechMessage } from './speech-transport.js';

const LOG_PREFIX = '[environment-bridge]';
const PROTOCOL_VERSION = 1;
const MAX_PENDING_AUDIO_UTTERANCES = 2;
const DIAGNOSTIC_TELEMETRY_INTERVAL_MS = 1_000;
const MAX_DIAGNOSTIC_EVENTS_PER_WINDOW = 20;
const CONTROL_SOCKET_MAX_PAYLOAD = 16 * 1024 * 1024;
const MAX_ACTION_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_FEEDBACK = 64;
const MAX_MOVEMENT_UPDATES = 128;
const MOVEMENT_UPDATE_RECEIPT_TIMEOUT_MS = 5_000;
const MOVEMENT_UPDATE_UNKNOWN_TTL_MS = 60_000;
const SHUTDOWN_CANCEL_FLUSH_TIMEOUT_MS = 250;
const AUDIO_UTTERANCE_MAGIC = Buffer.from('AIKAUD01', 'ascii');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function validateBridgeUrl(
  raw: string,
  protocols: readonly [string, string],
  label: string,
): URL {
  const parsed = new URL(raw);
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${label} must use ${protocols[0]}// or ${protocols[1]}//`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (parsed.protocol === protocols[0] && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`${label} must use ${protocols[1]}// for non-loopback hosts`);
  }
  return parsed;
}

interface DiagnosticEvent {
  timestamp: string;
  kind: string;
  bytes?: number;
  status?: string;
  message?: string;
}

interface DiagnosticWindow {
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

export interface BridgeConfig {
  adapterUrl: string;
  transport?: 'local' | 'ssh' | 'cloudflare';
  followRobot?: boolean;
  remoteAdapterUrl?: string;
  adapterToken: string;
  coreUrl: string;
  serviceToken: string;
  graph: string;
}

interface ServiceConfig {
  services?: Record<string, Record<string, unknown>>;
}

function configValue(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === 'string' ? value.trim() : '';
}

export function readConfig(): BridgeConfig {
  let serviceConfig: ServiceConfig = {};
  try {
    serviceConfig = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'etc', 'services.json'), 'utf8'),
    ) as ServiceConfig;
  } catch {}
  const service = serviceConfig.services?.['environment-bridge'] ?? {};
  const adapterUrl = configValue(service, 'adapterUrl');
  const graph = process.env.MH_ENVIRONMENT_GRAPH?.trim()
    || configValue(service, 'graph')
    || 'environment';
  const adapterToken = process.env.MH_ENVIRONMENT_ADAPTER_TOKEN?.trim() || '';
  const serviceToken = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN?.trim() || '';
  const coreUrl = process.env.MH_ENVIRONMENT_CORE_URL?.trim()
    || 'http://127.0.0.1:4321';

  if (!adapterUrl) throw new Error('Environment adapter URL is not configured');
  const parsed = validateBridgeUrl(adapterUrl, ['ws:', 'wss:'], 'Environment adapter URL');
  const transport = (configValue(service, 'transport') || 'local') as BridgeConfig['transport'];
  const rawRemoteAdapterUrl = configValue(service, 'remoteAdapterUrl');
  const remoteAdapterUrl = rawRemoteAdapterUrl
    ? validateBridgeUrl(rawRemoteAdapterUrl, ['ws:', 'wss:'], 'Environment remote adapter URL').toString()
    : undefined;
  const parsedCoreUrl = validateBridgeUrl(coreUrl, ['http:', 'https:'], 'Environment core URL');
  if (!adapterToken) throw new Error('MH_ENVIRONMENT_ADAPTER_TOKEN is not configured');
  if (!serviceToken) throw new Error('MH_ENVIRONMENT_BRIDGE_TOKEN is not configured');
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(graph)) {
    throw new Error('Environment graph name is invalid');
  }

  return {
    adapterUrl: parsed.toString(),
    followRobot: service.followRobot === true,
    transport,
    remoteAdapterUrl,
    adapterToken,
    coreUrl: parsedCoreUrl.toString().replace(/\/$/, ''),
    serviceToken,
    graph,
  };
}



export function websocketMessageIsBinary(
  raw: RawData | string,
  isBinary?: boolean,
): boolean {
  if (isBinary === true) return true;
  if (typeof raw === 'string') return false;
  const encoded = rawDataBuffer(raw);
  return encoded.subarray(0, AUDIO_UTTERANCE_MAGIC.length).equals(AUDIO_UTTERANCE_MAGIC);
}

function rawDataBuffer(raw: RawData | string): Buffer {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(raw);
}

function environmentObservation(value: unknown): EnvironmentObservation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const observation = value as Partial<EnvironmentObservation>;
  if (
    typeof observation.environmentId !== 'string'
    || typeof observation.adapter !== 'string'
    || typeof observation.sessionId !== 'string'
    || typeof observation.timestamp !== 'string'
    || !observation.capabilities
    || typeof observation.capabilities !== 'object'
  ) {
    return undefined;
  }
  return observation as EnvironmentObservation;
}

async function summarizeHttpErrorBody(response: Response): Promise<string> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const body = (await response.text().catch(() => '')).trim();
  if (!body) return response.statusText || 'empty error body';
  if (contentType.includes('text/html') || /^<!doctype\s+html|^<html\b/i.test(body)) {
    return response.statusText || 'HTML error response';
  }
  const singleLine = body.replace(/\s+/g, ' ');
  return singleLine.length > 300 ? `${singleLine.slice(0, 297)}...` : singleLine;
}

async function postJson(
  config: BridgeConfig,
  route: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(`${config.coreUrl}${route}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.serviceToken}`,
      'Content-Type': 'application/json',
      'X-MetaHuman-Environment-Graph': config.graph,
    },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`MetaHuman environment API failed (${response.status}): ${await summarizeHttpErrorBody(response)}`);
  }
  const result = await response.json().catch(() => undefined);
  return result && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : undefined;
}

async function postDiagnosticAudio(
  config: BridgeConfig,
  utterance: ParsedAudioUtterance,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${config.coreUrl}/api/environment-bridge/diagnostics/audio`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.serviceToken}`,
      'Content-Type': 'audio/wav',
      'X-Environment-Session-Id': utterance.metadata.sessionId,
      'X-Environment-Utterance-Id': utterance.metadata.utteranceId,
      'X-Environment-Timestamp': utterance.metadata.endedAt,
      'X-Environment-Duration-Ms': String(utterance.metadata.durationMs),
      'X-Environment-Wake-Triggered': String(utterance.metadata.wakeTriggered),
      'X-Environment-Truncated': String(utterance.metadata.truncated),
    },
    body: new Uint8Array(utterance.wav),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Environment diagnostic audio API failed (${response.status})`);
  }
}

export async function consumeActionStream(
  config: BridgeConfig,
  sessionId: string,
  sendAction: (action: Record<string, unknown>) => Promise<void>,
  signal: AbortSignal,
  cancelAction?: (cancellation: Record<string, unknown>) => void,
  readVisual?: (request: Record<string, unknown>) => void,
  ready?: () => void,
  sendTextStream?: (message: Record<string, unknown>) => void,
): Promise<void> {
  const url = new URL('/api/environment-bridge/stream', config.coreUrl);
  url.searchParams.set('sessionId', sessionId);
  url.searchParams.set('limit', '32');
  const response = await fetch(url, {
    redirect: 'error',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${config.serviceToken}`,
    },
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Environment action stream failed (${response.status})`);
  }

  ready?.();
  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    if (signal.aborted) return;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        if (signal.aborted) return;
        throw new Error('Environment action stream ended unexpectedly');
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice('event:'.length).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
          }
        }
        const rawData = dataLines.length > 0 ? dataLines.join('\n') : undefined;
        if (!rawData) continue;
        if (event === 'cancellations') {
          const data = JSON.parse(rawData) as { cancellations: Record<string, unknown>[] };
          if (!cancelAction) throw new Error('Action stream requires its cancellation transport');
          for (const cancellation of data.cancellations) cancelAction(cancellation);
          continue;
        }
        if (event === 'visual-reads') {
          if (!readVisual) throw new Error('Bridge stream requires its camera read transport');
          const data = JSON.parse(rawData) as { reads: Record<string, unknown>[] };
          for (const request of data.reads) readVisual(request);
          continue;
        }
        if (event === 'messages') {
          const data = JSON.parse(rawData) as { messages?: unknown[] };
          for (const item of data.messages ?? []) {
            if (!item || typeof item !== 'object') continue;
            sendTextStream?.(item as Record<string, unknown>);
          }
          continue;
        }
        if (event !== 'actions') continue;
        const data = JSON.parse(rawData) as { actions?: unknown[] };
        for (const action of data.actions ?? []) {
          if (!action || typeof action !== 'object') continue;
          await sendAction(action as Record<string, unknown>);
        }
      }
      if (buffer.length > MAX_ACTION_STREAM_BUFFER_BYTES) {
        throw new Error('Environment action stream frame exceeded maximum buffer size');
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
  }
}

async function connectOnce(
  config: BridgeConfig,
  signal: AbortSignal,
  ready?: () => void,
  shutdownSignal: AbortSignal = signal,
): Promise<void> {
  if (signal.aborted) return;
  const websocket = new WebSocket(config.adapterUrl, {
    maxPayload: CONTROL_SOCKET_MAX_PAYLOAD,
    perMessageDeflate: false,
    followRedirects: false,
  });
  const localAbort = new AbortController();
  let diagnosticTimer: NodeJS.Timeout | undefined;
  let detachHeartbeat: (() => void) | undefined;
  let cancelActiveContinuousMovesOnShutdown: (() => Promise<void>) | undefined;
  let shutdownFlushPromise: Promise<void> | undefined;
  const abort = () => {
    localAbort.abort();
    if (shutdownSignal.aborted && websocket.readyState === WebSocket.OPEN && cancelActiveContinuousMovesOnShutdown) {
      shutdownFlushPromise = cancelActiveContinuousMovesOnShutdown()
        .catch(() => undefined)
        .finally(() => {
          if (websocket.readyState === WebSocket.OPEN) {
            websocket.close(1000, 'environment bridge stopping');
          }
        });
      return;
    }
    if (websocket.readyState === WebSocket.CONNECTING) websocket.terminate();
    else if (websocket.readyState === WebSocket.OPEN) websocket.close(1000, 'environment bridge stopping');
  };
  signal.addEventListener('abort', abort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const opened = () => { cleanup(); resolve(); };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const closed = () => failed(new Error('Environment connection closed before opening'));
      const cleanup = () => {
        websocket.removeListener('open', opened);
        websocket.removeListener('error', failed);
        websocket.removeListener('close', closed);
      };
      websocket.once('open', opened);
      websocket.once('error', failed);
      websocket.once('close', closed);
    });
    detachHeartbeat = attachSocketHeartbeat(websocket);
    let actionStream: Promise<void> | undefined;
    const pendingFeedbackByAction = new Map<string, EnvironmentFeedback>();
    let latestObservation: EnvironmentObservation | undefined;
    let pendingAudioUtterances = 0;
    let audioQueue = Promise.resolve();
    let diagnosticSessionId = '';
    let observedTelemetryFlush: Promise<void> | undefined;
    const awaitingAdapterAcceptance = new Set<string>();
    const activeContinuousMoves = new Map<string, { actionId: string; sessionId: string; bodyLease?: unknown }>();
    const mediaUploads = new Set<Promise<void>>();
    let pendingSensorState: Record<string, unknown> | undefined;
    let observedSensorFlush: Promise<void> | undefined;
    const flushSensorState = createCoalescedTaskRunner(async () => {
      const current = pendingSensorState;
      pendingSensorState = undefined;
      if (current && !localAbort.signal.aborted) {
        await postJson(config, '/api/environment-bridge/telemetry', current, localAbort.signal);
      }
    });
    const diagnostics: DiagnosticWindow = {
      startedAt: Date.now(),
      inboundBytes: 0,
      outboundBytes: 0,
      inboundMessages: 0,
      outboundMessages: 0,
      imageFrames: 0,
      imageBytes: 0,
      audioUtterances: 0,
      audioBytes: 0,
      events: [],
    };

    const diagnosticEvent = (event: DiagnosticEvent) => {
      diagnostics.events.push(event);
      if (diagnostics.events.length > MAX_DIAGNOSTIC_EVENTS_PER_WINDOW) {
        diagnostics.events.splice(
          0,
          diagnostics.events.length - MAX_DIAGNOSTIC_EVENTS_PER_WINDOW,
        );
      }
    };

    const sendMessage = (message: Record<string, unknown>, requireOpen = false) => {
      if (websocket.readyState !== WebSocket.OPEN) {
        if (requireOpen) {
          throw new Error('Environment adapter socket is not open');
        }
        return;
      }
      const encoded = JSON.stringify(message);
      diagnostics.outboundBytes += Buffer.byteLength(encoded);
      diagnostics.outboundMessages += 1;
      if (message.type === 'environment.action' && message.action && typeof message.action === 'object') {
        const action = message.action as Record<string, unknown>;
        if (action.type === 'stop') {
          diagnosticEvent({
            timestamp: new Date().toISOString(),
            kind: 'movement.stop',
            status: 'dispatched',
            message: typeof action.id === 'string' ? action.id : undefined,
          });
        }
      }
      websocket.send(encoded);
    };

    cancelActiveContinuousMovesOnShutdown = async () => {
      if (websocket.readyState !== WebSocket.OPEN || activeContinuousMoves.size === 0) return;
      const now = Date.now();
      const moves = [...activeContinuousMoves.values()];
      activeContinuousMoves.clear();
      const sends = moves.map(move => {
        const payload = {
          type: 'environment.cancel',
          version: PROTOCOL_VERSION,
          sessionId: move.sessionId || diagnosticSessionId,
          actionId: move.actionId,
          cancellationId: `${move.actionId}:bridge-shutdown:${now}`,
          ...(move.bodyLease !== undefined ? { bodyLease: move.bodyLease } : {}),
          reason: 'MetaHuman Environment Bridge shutting down',
        };
        const encoded = JSON.stringify(payload);
        diagnostics.outboundBytes += Buffer.byteLength(encoded);
        diagnostics.outboundMessages += 1;
        return new Promise<void>(resolve => {
          try {
            websocket.send(encoded, () => resolve());
          } catch {
            resolve();
          }
        });
      });
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(sends),
          new Promise<void>(resolve => {
            flushTimer = setTimeout(resolve, SHUTDOWN_CANCEL_FLUSH_TIMEOUT_MS);
            flushTimer.unref?.();
          }),
        ]);
      } finally {
        if (flushTimer) clearTimeout(flushTimer);
      }
    };

    const reportActionDelivery = async (actionId: string, message: string, stage: 'prepare' | 'send' | 'acceptance') => {
      await postJson(config, '/api/environment-bridge/action-result', {
        id: `delivery-feedback-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        type: stage === 'prepare' ? 'failed' : 'outcome_unknown',
        message,
        actionId,
        data: { producer: 'environment-bridge', delivery: {
          stage, outcome: stage === 'prepare' ? 'not_sent' : 'unknown',
        } },
      }, AbortSignal.any([shutdownSignal, AbortSignal.timeout(4_000)]));
    };

    interface PendingMovementUpdate {
      key: string;
      requestId: string;
      sessionId: unknown;
      timer?: ReturnType<typeof setTimeout>;
      evictTimer?: ReturnType<typeof setTimeout>;
      unknown: boolean;
    }
    const movementUpdates = new Map<string, PendingMovementUpdate>();
    const deleteMovementUpdate = (key: string) => {
      const existing = movementUpdates.get(key);
      if (!existing) return;
      clearTimeout(existing.timer);
      clearTimeout(existing.evictTimer);
      movementUpdates.delete(key);
    };
    const scheduleUnknownUpdateEviction = (pending: PendingMovementUpdate) => {
      clearTimeout(pending.evictTimer);
      pending.evictTimer = setTimeout(() => {
        if (movementUpdates.get(pending.key) === pending) {
          movementUpdates.delete(pending.key);
        }
      }, MOVEMENT_UPDATE_UNKNOWN_TTL_MS);
      pending.evictTimer.unref?.();
    };
    const uncertainUpdate = async (pending: PendingMovementUpdate, reason: string) => {
      clearTimeout(pending.timer);
      if (pending.unknown) return;
      pending.unknown = true;
      scheduleUnknownUpdateEviction(pending);
      await reportActionDelivery(pending.requestId, reason, 'acceptance');
    };
    const sendAction = async (action: Record<string, unknown>) => {
      const actionId = typeof action.id === 'string' ? action.id : '';
      if (action.movementUpdate) {
        const update = action.movementUpdate as { actionId: string; revision: number; controls: Record<string, number> };
        const state = latestObservation?.state;
        const owner = state?.activeMovementUpdates as Record<string, unknown> | undefined;
        const key = `${update.actionId}:${update.revision}`;
        const pending: PendingMovementUpdate = { key, requestId: actionId, sessionId: action.sessionId, unknown: false };
        if (owner?.version !== 1 || owner.available !== true) {
          await reportActionDelivery(actionId, 'Active steering v1 is unsupported or unavailable on this body session', 'prepare');
          return;
        }
        if (websocket.readyState !== WebSocket.OPEN) {
          await reportActionDelivery(actionId, 'Environment adapter socket is not open', 'prepare');
          return;
        }
        deleteMovementUpdate(key);
        movementUpdates.set(key, pending);
        while (movementUpdates.size > MAX_MOVEMENT_UPDATES) {
          const oldestKey = movementUpdates.keys().next().value;
          if (typeof oldestKey !== 'string') break;
          deleteMovementUpdate(oldestKey);
        }
        pending.timer = setTimeout(() => {
          void uncertainUpdate(pending, 'Steering acknowledgement timed out; reconcile delivery before another update').catch(error => {
            connectionFailure = error;
            websocket.close(1011, 'steering receipt delivery failed');
          });
        }, MOVEMENT_UPDATE_RECEIPT_TIMEOUT_MS);
        try {
          sendMessage({ type: 'environment.action.update', version: 1, sessionId: action.sessionId,
            gatewayInstance: owner?.gatewayInstance, robotId: owner?.robotId, epoch: owner?.epoch,
            actionId: update.actionId, bodyLease: action.bodyLease, revision: update.revision,
            validForMs: owner?.maxValidityMs, controls: update.controls }, true);
        } catch (error) {
          deleteMovementUpdate(key);
          await reportActionDelivery(actionId, (error as Error).message, 'send');
        }
        return;
      }
      const actionTiming = mergeEnvironmentActionTiming(
        action.timing,
        { bridgeActionSentAt: new Date().toISOString() },
      );
      const timedAction = { ...action, timing: actionTiming };
      if (actionId) awaitingAdapterAcceptance.add(actionId);
      if (action.type !== 'speak') {
        if (websocket.readyState !== WebSocket.OPEN) {
          if (actionId) {
            awaitingAdapterAcceptance.delete(actionId);
            await reportActionDelivery(actionId, 'Environment adapter socket is not open', 'prepare');
          }
          return;
        }
        const isContinuousMove = action.type === 'move'
          && (action.continuous === true || Boolean(action.locomotionGoal));
        if (isContinuousMove && actionId) {
          activeContinuousMoves.set(actionId, {
            actionId,
            sessionId: typeof action.sessionId === 'string' && action.sessionId.trim()
              ? action.sessionId.trim()
              : diagnosticSessionId,
            bodyLease: action.bodyLease,
          });
        }
        try {
          sendMessage({
            type: 'environment.action',
            version: PROTOCOL_VERSION,
            action: timedAction,
          }, true);
          if (action.type === 'stop') {
            activeContinuousMoves.clear();
          }
        } catch (error) {
          if (actionId) {
            activeContinuousMoves.delete(actionId);
            awaitingAdapterAcceptance.delete(actionId);
            await reportActionDelivery(actionId, (error as Error).message, 'send');
          }
        }
        return;
      }

      const artifactId = typeof action.speechArtifactId === 'string'
        ? action.speechArtifactId
        : '';
      const durationMs = typeof action.speechDurationMs === 'number'
        ? action.speechDurationMs
        : 0;
      const artifact = artifactId ? claimRobotSpeech(artifactId) : null;
      if (!actionId || !artifact) {
        if (actionId) {
          awaitingAdapterAcceptance.delete(actionId);
          await reportActionDelivery(actionId, 'robot speech artifact is unavailable', 'prepare');
        }
        return;
      }

      let sending = false;
      try {
        const actionMeta = action.metadata && typeof action.metadata === 'object'
          ? action.metadata as Record<string, unknown>
          : undefined;
        const speechText = typeof actionMeta?.speechText === 'string'
          ? actionMeta.speechText
          : undefined;
        const packet = encodeRobotSpeechMessage({
          sessionId: diagnosticSessionId || String(action.sessionId || ''),
          actionId,
          durationMs,
          artifact,
          ...(speechText ? { text: speechText } : {}),
        });
        if (websocket.readyState !== WebSocket.OPEN) {
          throw new Error('Environment adapter socket is not open');
        }
        sending = true;
        await new Promise<void>((resolve, reject) => {
          websocket.send(packet, error => error ? reject(error) : resolve());
        });
        diagnostics.outboundBytes += packet.length;
        diagnostics.outboundMessages += 1;
        diagnosticEvent({
          timestamp: new Date().toISOString(),
          kind: 'speech.render',
          bytes: artifact.pcm.length,
          status: 'dispatched',
          message: actionId,
        });
      } catch (error) {
        awaitingAdapterAcceptance.delete(actionId);
        await reportActionDelivery(actionId, (error as Error).message, sending ? 'send' : 'prepare');
      }
    };

    let lastTelemetryError: string | undefined;
    let lastFlushedTelemetryState: string | undefined;
    let lastFlushedHadTraffic = false;
    const flushTelemetry = createCoalescedTaskRunner(async () => {
      if (!diagnosticSessionId || shutdownSignal.aborted) return;
      const now = Date.now();
      const intervalMs = Math.max(1, now - diagnostics.startedAt);
      const eventsToSend = diagnostics.events.slice();
      const counters = {
        inboundBytes: diagnostics.inboundBytes,
        outboundBytes: diagnostics.outboundBytes,
        inboundMessages: diagnostics.inboundMessages,
        outboundMessages: diagnostics.outboundMessages,
        imageFrames: diagnostics.imageFrames,
        imageBytes: diagnostics.imageBytes,
        audioUtterances: diagnostics.audioUtterances,
        audioBytes: diagnostics.audioBytes,
      };
      const hasCounterActivity = Object.values(counters).some(count => count > 0);
      const mutableStateFingerprint = JSON.stringify({
        sessionId: diagnosticSessionId,
        robotId: diagnostics.robotId,
        microphoneLevel: diagnostics.microphoneLevel,
        pendingAudioUtterances,
        transcriptionStatus: diagnostics.transcriptionStatus,
        transcript: diagnostics.transcript,
        robotStatus: diagnostics.robotStatus,
        freestyleMovement: diagnostics.freestyleMovement,
        movementPlan: diagnostics.movementPlan,
      });
      if (
        !hasCounterActivity
        && eventsToSend.length === 0
        && !lastFlushedHadTraffic
        && mutableStateFingerprint === lastFlushedTelemetryState
      ) {
        diagnostics.startedAt = now;
        return;
      }
      await postJson(config, '/api/environment-bridge/telemetry', {
        sessionId: diagnosticSessionId,
        timestamp: new Date(now).toISOString(),
        intervalMs,
        robotId: diagnostics.robotId,
        ...counters,
        microphoneLevel: diagnostics.microphoneLevel,
        pendingAudioUtterances,
        transcriptionStatus: diagnostics.transcriptionStatus,
        transcript: diagnostics.transcript,
        robotStatus: diagnostics.robotStatus,
        freestyleMovement: diagnostics.freestyleMovement,
        movementPlan: diagnostics.movementPlan,
        events: eventsToSend,
      }, AbortSignal.any([shutdownSignal, AbortSignal.timeout(4_000)]));
      lastTelemetryError = undefined;
      lastFlushedTelemetryState = mutableStateFingerprint;
      lastFlushedHadTraffic = hasCounterActivity;
      diagnostics.startedAt = now;
      diagnostics.inboundBytes -= counters.inboundBytes;
      diagnostics.outboundBytes -= counters.outboundBytes;
      diagnostics.inboundMessages -= counters.inboundMessages;
      diagnostics.outboundMessages -= counters.outboundMessages;
      diagnostics.imageFrames -= counters.imageFrames;
      diagnostics.imageBytes -= counters.imageBytes;
      diagnostics.audioUtterances -= counters.audioUtterances;
      diagnostics.audioBytes -= counters.audioBytes;
      if (eventsToSend.length > 0) {
        const sentEvents = new Set(eventsToSend);
        diagnostics.events = diagnostics.events.filter(event => !sentEvents.has(event));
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
      diagnostics.imageFrames += 1;
      diagnostics.imageBytes += bytes;
      diagnosticEvent({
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
      diagnostics.freestyleMovement = {
        supported: value.supported === true,
        enabled: value.enabled === true,
        available: value.available === true,
      };
    };

    diagnosticTimer = setInterval(() => {
      const flush = flushTelemetry();
      if (flush === observedTelemetryFlush) return;
      observedTelemetryFlush = flush;
      void flush
        .catch(error => {
          const message = (error as Error).message;
          if (!signal.aborted && message !== lastTelemetryError) {
            lastTelemetryError = message;
            console.error(`${LOG_PREFIX} diagnostic telemetry failed: ${message}`);
          }
        })
        .finally(() => {
          if (observedTelemetryFlush === flush) observedTelemetryFlush = undefined;
        });
    }, DIAGNOSTIC_TELEMETRY_INTERVAL_MS);
    diagnosticTimer.unref?.();

    sendMessage({
      type: 'bridge.connect',
      version: PROTOCOL_VERSION,
      token: config.adapterToken,
    });

    const sendAudioResult = (
      metadata: Pick<AudioUtteranceMetadata, 'utteranceId'>,
      status: 'completed' | 'ignored' | 'failed',
      message: string,
      transcript?: string,
    ) => {
      sendMessage({
        type: 'audio.utterance.result',
        version: PROTOCOL_VERSION,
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
        console.error(`${LOG_PREFIX} rejected audio utterance: ${(error as Error).message}`);
        return;
      }
      if (!latestObservation) {
        sendAudioResult(utterance.metadata, 'failed', 'Environment observation is not ready');
        return;
      }
      if (utterance.metadata.sessionId !== latestObservation.sessionId) {
        sendAudioResult(utterance.metadata, 'failed', 'Audio utterance session does not match the connected environment');
        return;
      }
      const sourceObservation = latestObservation;
      diagnosticSessionId = sourceObservation.sessionId;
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
          }, localAbort.signal);
        } catch (error) {
          console.error(`${LOG_PREFIX} display feedback ${stage} was not admitted: ${(error as Error).message}`);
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
      diagnosticEvent({
        timestamp: utterance.metadata.endedAt,
        kind: 'audio.utterance',
        bytes: raw.length,
        status: utterance.metadata.truncated ? 'truncated' : 'complete',
        message: utterance.metadata.utteranceId,
      });
      if (utterance.metadata.format === 'wav') {
        const mediaUpload = postDiagnosticAudio(config, utterance, localAbort.signal).catch(error => {
          diagnosticEvent({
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
          if (localAbort.signal.aborted) return;
          diagnostics.transcriptionStatus = 'transcribing';
          const observation = await transcribeAudioUtterance(
            utterance,
            sourceObservation,
            transcribeAudio,
            undefined,
            localAbort.signal,
          );
          if (!observation) {
            diagnostics.transcriptionStatus = 'ignored';
            finishAudio('ignored', 'No speech was transcribed');
            return;
          }
          if (localAbort.signal.aborted) return;
          const admission = await postJson(
            config,
            '/api/environment-bridge/observation',
            observation as unknown as Record<string, unknown>,
            localAbort.signal,
          );
          if (admission?.graphQueued === false) {
            const reason = typeof admission.reason === 'string' ? admission.reason : 'not_admitted';
            throw new Error(
              reason === 'no_active_authorized_user'
                ? 'Sign in to MetaHuman as the owner to process spoken input'
                : `Utterance was not admitted (${reason})`,
            );
          }
          diagnostics.transcriptionStatus = 'completed';
          diagnostics.transcript = observation.text?.[0]?.text;
          diagnosticEvent({
            timestamp: observation.timestamp,
            kind: 'audio.transcription',
            status: 'completed',
            message: diagnostics.transcript,
          });
          finishAudio('completed', 'Utterance transcribed', diagnostics.transcript);
          console.log(
            `${LOG_PREFIX} transcribed utterance=${utterance.metadata.utteranceId}`
            + ` durationMs=${utterance.metadata.durationMs}`,
          );
        } catch (error) {
          if (localAbort.signal.aborted || (error as Error)?.name === 'AbortError') {
            return;
          }
          const message = (error as Error).message;
          diagnostics.transcriptionStatus = 'failed';
          diagnosticEvent({
            timestamp: new Date().toISOString(),
            kind: 'audio.transcription',
            status: 'failed',
            message,
          });
          console.error(
            `${LOG_PREFIX} transcription failed utterance=${utterance.metadata.utteranceId}: ${message}`,
          );
          finishAudio('failed', message);
        } finally {
          pendingAudioUtterances -= 1;
        }
      };
      audioQueue = audioQueue.then(processUtterance, processUtterance);
    };

    let connectionFailure: unknown;
    let inboundMessages: SerialTaskQueue | undefined;
    let connectionReady: Promise<void> | undefined;
    await new Promise<void>((resolve, reject) => {
      inboundMessages = createSerialTaskQueue(reject);
      websocket.on('message', (raw: RawData | string, isBinary?: boolean) => {
        const incoming = rawDataBuffer(raw);
        diagnostics.inboundBytes += incoming.length;
        diagnostics.inboundMessages += 1;
        if (websocketMessageIsBinary(raw, isBinary)) {
          enqueueAudioUtterance(incoming);
          return;
        }
        let message: Record<string, unknown>;
        let correlatedObservation: EnvironmentObservation | undefined;
        let orderingKey: string | undefined;
        let dependency: Promise<void> | undefined;
        try {
          message = JSON.parse(incoming.toString()) as Record<string, unknown>;
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid adapter message');
          const telemetry = message.telemetry as Record<string, unknown> | undefined;
          const recognition = telemetry?.kind === 'vision.recognition';
          const locomotion = telemetry?.kind === 'robot.status' && telemetry.locomotionMeasurement !== undefined;
          if (message.type === 'environment.telemetry' && (recognition || locomotion)) {
            if (message.sessionId !== latestObservation?.sessionId || localAbort.signal.aborted) return;
            pendingSensorState = { ...pendingSensorState, sessionId: message.sessionId,
              ...(recognition ? { perception: normalizeEnvironmentPerception(telemetry!.perception),
                recognitionProcessing: telemetry!.processing, recognitionReportedAt: telemetry!.timestamp }
                : { locomotionMeasurement: telemetry!.locomotionMeasurement }) };
            const operation = flushSensorState();
            if (operation !== observedSensorFlush) {
              observedSensorFlush = operation;
              void operation.catch(error => {
                if (!localAbort.signal.aborted) {
                  console.error(`${LOG_PREFIX} sensor delivery failed: ${(error as Error).message}`);
                  websocket.close(1011, 'sensor delivery failed');
                }
              });
            }
            if (recognition) return;
            // Ordinary status attribution still follows the existing diagnostics path.
          }
          const feedback = message.type === 'environment.feedback'
            && message.feedback && typeof message.feedback === 'object'
            ? message.feedback as unknown as EnvironmentFeedback : undefined;
          if (feedback?.actionId) {
            pendingFeedbackByAction.delete(feedback.actionId);
            pendingFeedbackByAction.set(feedback.actionId, structuredClone(feedback));
            while (pendingFeedbackByAction.size > MAX_PENDING_FEEDBACK) {
              const oldestKey = pendingFeedbackByAction.keys().next().value;
              if (oldestKey === undefined) break;
              pendingFeedbackByAction.delete(oldestKey);
            }
          }
          const receiptActionId = feedback?.actionId
            ?? (message.type === 'environment.action.update.result' ? message.actionId : undefined);
          orderingKey = typeof receiptActionId === 'string'
            ? `action:${receiptActionId}`
            : message.type === 'behavior.settings'
              ? 'behavior.settings'
              : undefined;
          const observation = message.type === 'environment.observation' ? environmentObservation(message.observation) : undefined;
          const rawObservationActionId = typeof observation?.metadata?.actionId === 'string'
            ? observation.metadata.actionId
            : '';
          const matchedPending = rawObservationActionId
            ? pendingFeedbackByAction.get(rawObservationActionId)
            : undefined;
          correlatedObservation = observation && matchedPending
            ? attachCorrelatedFeedback(observation, matchedPending)
            : observation;
          if (matchedPending && correlatedObservation?.feedback?.some(item => item.id === matchedPending.id)) {
            pendingFeedbackByAction.delete(rawObservationActionId);
          }
          const observationActionId = correlatedObservation?.metadata?.actionId ?? correlatedObservation?.visual?.metadata?.actionId
            ?? correlatedObservation?.feedback?.find(item => item.actionId)?.actionId;
          // One connection queue, ordered per action for receipts, on its own lane
          // for behavior.settings RPCs, and in receive order for observations.
          // A result's observation follows its receipts; slow observations or
          // transcriptions cannot hold admission ACKs or settings requests.
          dependency = orderingKey ? connectionReady
            : typeof observationActionId === 'string' ? inboundMessages?.pending(`action:${observationActionId}`) : undefined;
        } catch (error) {
          inboundMessages?.enqueue(async () => { throw error; });
          return;
        }
        const queued = inboundMessages?.enqueue(async () => {
          if (message.type === 'behavior.settings') {
            const requestId = message.requestId;
            const resultType = `${message.type}.result`;
            try {
              const settings = await postJson(config, '/api/environment-bridge/behavior-settings',
                message.enabled === undefined ? {} : { enabled: message.enabled },
                AbortSignal.any([localAbort.signal, AbortSignal.timeout(4000)]));
              sendMessage({ ...settings, type: resultType, version: PROTOCOL_VERSION, requestId });
            } catch (error) {
              if (!localAbort.signal.aborted) sendMessage({ type: resultType,
                version: PROTOCOL_VERSION, requestId, error: (error as Error).message });
            }
            return;
          }
          if (message.type === 'bridge.ready') {
            const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
            if (!sessionId) throw new Error('Environment adapter omitted sessionId');
            diagnosticSessionId = sessionId;
            const observation = message.observation;
            const connectedObservation = environmentObservation(observation);
            if (connectedObservation) {
              latestObservation = connectedObservation;
              recordVisual(connectedObservation);
              recordFreestyleMovement(connectedObservation);
              await postJson(
                config,
                '/api/environment-bridge/observation',
                connectedObservation as unknown as Record<string, unknown>,
                localAbort.signal,
              );
            }
            if (!actionStream) {
              actionStream = consumeActionStream(
                config,
                sessionId,
                sendAction,
                localAbort.signal,
                cancellation => sendMessage({ type: 'environment.cancel', version: PROTOCOL_VERSION, ...cancellation }),
                request => sendMessage(request),
                ready,
                item => sendMessage({ type: 'environment.text_stream', version: PROTOCOL_VERSION, sessionId, message: item }),
              )
                .catch((error) => {
                  if (!localAbort.signal.aborted) reject(error);
                });
            }
            console.log(`${LOG_PREFIX} ready session=${sessionId} adapter=${config.adapterUrl}`);
            return;
          }
          if (message.type === 'environment.visual.result') {
            await postJson(config, '/api/environment-bridge/visual-result', message, localAbort.signal);
            return;
          }
          if (message.type === 'environment.observation') {
            const receivedObservation = correlatedObservation;
            if (receivedObservation) {
              diagnosticSessionId = receivedObservation.sessionId;
              recordVisual(receivedObservation);
              recordFreestyleMovement(receivedObservation);
              const enriched = { ...receivedObservation };
              latestObservation = enriched;
              const obsResult = await postJson(
                config,
                '/api/environment-bridge/observation',
                enriched as unknown as Record<string, unknown>,
                localAbort.signal,
              );
              const admitted = obsResult?.graphQueued !== false;
              sendMessage({
                type: 'environment.observation.ack',
                observationId: receivedObservation.id,
                admitted,
                ...(typeof obsResult?.reason === 'string' ? { reason: obsResult.reason } : {}),
              });
            }
            return;
          }
          if (message.type === 'environment.action.update.result') {
            const key = `${message.actionId}:${message.revision}`;
            const pending = movementUpdates.get(key);
            if (pending && message.version === 1 && message.sessionId === pending.sessionId && typeof message.status === 'string'
              && ['acknowledged', 'rejected', 'outcome_unknown'].includes(message.status)) {
              clearTimeout(pending.timer);
              if (message.status === 'outcome_unknown') {
                pending.unknown = true;
                scheduleUnknownUpdateEviction(pending);
              } else {
                deleteMovementUpdate(key);
              }
              await postJson(config, '/api/environment-bridge/action-result', {
                id: `update:${pending.requestId}:${message.status}`, timestamp: message.timestamp,
                type: message.status === 'acknowledged' ? 'completed' : message.status === 'outcome_unknown' ? 'outcome_unknown' : 'rejected',
                actionId: pending.requestId, message: message.message, data: { movementUpdate: message },
              }, localAbort.signal);
            } else if (pending) {
              await uncertainUpdate(pending, 'Invalid or mismatched steering v1 reply; delivery remains uncertain');
            }
            return;
          }
          if (message.type === 'environment.telemetry') {
            const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
            const telemetry = message.telemetry;
            if (sessionId && telemetry && typeof telemetry === 'object') {
              diagnosticSessionId = sessionId;
              const value = telemetry as Record<string, unknown>;
              if (typeof value.robot_id === 'string') diagnostics.robotId = value.robot_id;
              if (value.kind === 'audio.level' && typeof value.level === 'number') {
                diagnostics.microphoneLevel = Math.max(0, Math.min(1, value.level));
              } else if (value.kind === 'robot.status') {
                diagnostics.robotStatus = diagnostics.robotStatus?.robot_id === value.robot_id
                  && diagnostics.robotStatus?.epoch === value.epoch
                  ? { ...diagnostics.robotStatus, ...value } : { ...value };
                if (latestObservation) {
                  latestObservation = applyRobotStatusToEnvironmentObservation(
                    latestObservation,
                    value,
                  );
                }
              } else if (value.kind === 'movement.plan') {
                const status = typeof value.status === 'string' ? value.status : 'unknown';
                diagnostics.movementPlan = {
                  actionId: typeof value.actionId === 'string'
                    ? value.actionId
                    : diagnostics.movementPlan?.actionId,
                  sequence: typeof value.sequence === 'number'
                    ? value.sequence
                    : diagnostics.movementPlan?.sequence,
                  status,
                  frameCount: typeof value.frameCount === 'number'
                    ? value.frameCount
                    : diagnostics.movementPlan?.frameCount,
                  durationMs: typeof value.durationMs === 'number'
                    ? value.durationMs
                    : diagnostics.movementPlan?.durationMs,
                  activeFrame: typeof value.activeFrame === 'number'
                    ? value.activeFrame
                    : diagnostics.movementPlan?.activeFrame,
                  message: typeof value.message === 'string' ? value.message : undefined,
                  updatedAt: typeof value.timestamp === 'string'
                    ? value.timestamp
                    : new Date().toISOString(),
                };
                diagnosticEvent({
                  timestamp: diagnostics.movementPlan.updatedAt,
                  kind: 'movement.plan',
                  status,
                  message: `${diagnostics.movementPlan.actionId || 'unidentified'} frame=${diagnostics.movementPlan.activeFrame || 0}/${diagnostics.movementPlan.frameCount || 0}${diagnostics.movementPlan.message ? ` ${diagnostics.movementPlan.message}` : ''}`,
                });
              } else if (value.kind === 'movement.stop') {
                diagnosticEvent({
                  timestamp: typeof value.timestamp === 'string' ? value.timestamp : new Date().toISOString(),
                  kind: 'movement.stop',
                  status: typeof value.status === 'string' ? value.status : 'requested',
                  message: typeof value.actionId === 'string' ? value.actionId : undefined,
                });
              }
            }
            return;
          }
          if (message.type === 'environment.feedback') {
            const feedback = message.feedback;
            if (feedback && typeof feedback === 'object') {
              const receivedFeedback = feedback as unknown as EnvironmentFeedback;
              if (receivedFeedback.actionId) {
                if (environmentActionHasEnded(receivedFeedback)) {
                  activeContinuousMoves.delete(receivedFeedback.actionId);
                }
                awaitingAdapterAcceptance.delete(receivedFeedback.actionId);
              }
              diagnosticEvent({
                timestamp: receivedFeedback.timestamp,
                kind: 'action.feedback',
                status: receivedFeedback.type,
                message: receivedFeedback.message,
              });
              const result = await postJson(
                config,
                '/api/environment-bridge/action-result',
                feedback as Record<string, unknown>,
                localAbort.signal,
              );
              sendMessage({
                type: 'environment.feedback.ack',
                version: PROTOCOL_VERSION,
                feedbackId: receivedFeedback.id,
                actionId: receivedFeedback.actionId,
                admitted: receivedFeedback.type === 'accepted' ? result?.admitted === true : Boolean(result?.action),
              });
            }
          }
        }, orderingKey, dependency);
        if (message.type === 'bridge.ready') connectionReady = queued;
      });
      websocket.once('close', () => resolve());
      websocket.once('error', reject);
      localAbort.signal.addEventListener('abort', () => resolve(), { once: true });
    }).catch(error => {
      connectionFailure = error;
    });
    await shutdownFlushPromise;
    localAbort.abort();
    pendingSensorState = undefined;
    await observedSensorFlush?.catch(() => undefined); // Aborted delivery is drained before reconnecting.
    if (!shutdownSignal.aborted) await inboundMessages?.drain();
    await Promise.allSettled([...awaitingAdapterAcceptance].map(actionId => (
      reportActionDelivery(actionId, 'environment adapter disconnected before acceptance was confirmed', 'acceptance')
    )));
    awaitingAdapterAcceptance.clear();
    const pendingUpdates = [...movementUpdates.values()];
    for (const pending of pendingUpdates) {
      clearTimeout(pending.timer);
      clearTimeout(pending.evictTimer);
    }
    movementUpdates.clear();
    await Promise.allSettled(pendingUpdates.map(pending => uncertainUpdate(pending,
      'Environment adapter disconnected before steering acknowledgement; reconcile delivery before another update')));
    for (const pending of pendingUpdates) {
      clearTimeout(pending.evictTimer);
    }
    if (diagnosticTimer) clearInterval(diagnosticTimer);
    await audioQueue;
    await Promise.allSettled(mediaUploads);
    if (!shutdownSignal.aborted) {
      const finalTelemetryFlush = flushTelemetry();
      const finalTelemetryAlreadyObserved = finalTelemetryFlush === observedTelemetryFlush;
      await finalTelemetryFlush.catch(error => {
        const message = (error as Error).message;
        if (!finalTelemetryAlreadyObserved && !shutdownSignal.aborted && message !== lastTelemetryError) {
          lastTelemetryError = message;
          console.error(`${LOG_PREFIX} final diagnostic telemetry failed: ${message}`);
        }
      });
    }
    await actionStream;
    if (connectionFailure) throw connectionFailure;
  } finally {
    detachHeartbeat?.();
    if (diagnosticTimer) clearInterval(diagnosticTimer);
    signal.removeEventListener('abort', abort);
    localAbort.abort();
    await shutdownFlushPromise;
    if (websocket.readyState === WebSocket.OPEN) {
      websocket.close(1000, 'environment bridge stopping');
    }
    if (
      (shutdownSignal.aborted || signal.aborted)
      && (websocket.readyState === WebSocket.OPEN || websocket.readyState === 2)
    ) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, 250);
        const onClosed = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          clearTimeout(timer);
          websocket.removeListener('close', onClosed);
          websocket.removeListener('error', onClosed);
        };
        websocket.once('close', onClosed);
        websocket.once('error', onClosed);
      });
      if (websocket.readyState === WebSocket.OPEN || websocket.readyState === 2) {
        websocket.terminate();
      }
    }
    websocket.removeAllListeners();
  }
}

export async function runEnvironmentBridgeAgent(
  signal: AbortSignal,
  config = readConfig(),
): Promise<void> {
  let lock;
  try {
    lock = acquireLock('agent-environment-bridge', { exitOnSignal: false });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Lock already held:')) {
      throw new Error('Another Environment Bridge is already running');
    }
    throw error;
  }

  try {
    const remote = config.transport === 'ssh' || config.transport === 'cloudflare';
    if (!config.followRobot && remote && !config.remoteAdapterUrl) {
      throw new Error('Remote Environment Bridge transport requires remoteAdapterUrl');
    }
    await runBodyConnection({
      endpoints: config.followRobot
        ? [{ url: config.adapterUrl }, ...(remote && config.remoteAdapterUrl
          ? [{ url: config.remoteAdapterUrl, remote: true }] : [])]
        : [{ url: remote ? config.remoteAdapterUrl! : config.adapterUrl, remote }],
      token: config.adapterToken,
      connect: (adapterUrl, connectionSignal, ready) => connectOnce({ ...config, adapterUrl }, connectionSignal, ready, signal),
      changed: connections => postJson(
        config,
        '/api/environment-bridge/telemetry',
        { connections },
        AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      ).then(() => undefined),
    }, signal);
  } finally { lock.release(); }
}

export async function run(): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const config = readConfig();
    await runEnvironmentBridgeAgent(controller.signal, config);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
