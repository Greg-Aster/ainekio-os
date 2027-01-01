import fs from 'node:fs';
import { attachSocketHeartbeat, runBodyConnection } from './connections.js';
import { discoverMdnsBridgeEndpoints } from './mdns-discovery.js';
import path from 'node:path';
import WebSocket, { type RawData } from 'ws';
import { acquireLock } from '@metahuman/core';
import {
  normalizeEnvironmentPerception,
  resolveBridgeConnectionSettings,
  type EnvironmentFeedback,
  type EnvironmentObservation,
} from '@metahuman/core/environment-interface';
import { ROOT } from '@metahuman/core/paths';
import {
  createCoalescedTaskRunner,
  createSerialTaskQueue,
  type SerialTaskQueue,
} from './async-control.js';
import { createBridgeActionDispatcher } from './bridge-action-dispatch.js';
import { createBridgeAudioQueue, type BridgeAudioQueue } from './bridge-audio-queue.js';
import { createBridgeDiagnostics } from './bridge-diagnostics.js';
import { attachCorrelatedFeedback } from './feedback-correlation.js';
import {
  buildAdapterCoarticulationMessage,
  consumeActionStream,
  environmentObservation,
  postJson,
  rawDataBuffer,
  validateBridgeUrl,
  websocketMessageIsBinary,
  type BridgeConfig,
} from './core-transport.js';

export {
  consumeActionStream,
  websocketMessageIsBinary,
  type BridgeConfig,
} from './core-transport.js';

const LOG_PREFIX = '[environment-bridge]';
const PROTOCOL_VERSION = 1;
const CONTROL_SOCKET_MAX_PAYLOAD = 16 * 1024 * 1024;
const MAX_PENDING_FEEDBACK = 64;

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
  const resolved = resolveBridgeConnectionSettings(service, ROOT);
  const graph = process.env.MH_ENVIRONMENT_GRAPH?.trim()
    || configValue(service, 'graph')
    || 'environment';
  const adapterToken = process.env.MH_ENVIRONMENT_ADAPTER_TOKEN?.trim() || '';
  const serviceToken = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN?.trim() || '';
  const coreUrl = process.env.MH_ENVIRONMENT_CORE_URL?.trim()
    || 'http://127.0.0.1:4321';

  const parsedCoreUrl = validateBridgeUrl(coreUrl, ['http:', 'https:'], 'Environment core URL');
  if (!adapterToken) throw new Error('MH_ENVIRONMENT_ADAPTER_TOKEN is not configured');
  if (!serviceToken) throw new Error('MH_ENVIRONMENT_BRIDGE_TOKEN is not configured');
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(graph)) {
    throw new Error('Environment graph name is invalid');
  }

  return {
    adapterUrl: resolved.adapterUrl,
    additionalEndpoints: resolved.additionalEndpoints,
    mdnsDiscovery: resolved.mdnsDiscovery,
    mdnsService: resolved.mdnsService,
    adapterToken,
    coreUrl: parsedCoreUrl.toString().replace(/\/$/, ''),
    serviceToken,
    graph,
  };
}



async function connectOnce(
  config: BridgeConfig,
  signal: AbortSignal,
  ready?: () => void,
  shutdownSignal: AbortSignal = signal,
): Promise<void> {
  if (signal.aborted) return;
  const websocket = new WebSocket(config.adapterUrl, {
    headers: { Authorization: `Bearer ${config.adapterToken}` },
    maxPayload: CONTROL_SOCKET_MAX_PAYLOAD,
    perMessageDeflate: false,
    followRedirects: false,
  });
  const localAbort = new AbortController();
  let detachHeartbeat: (() => void) | undefined;
  let cancelActiveContinuousMovesOnShutdown: (() => Promise<void>) | undefined;
  let shutdownFlushPromise: Promise<void> | undefined;
  let latestObservation: EnvironmentObservation | undefined;
  let bridgeAudioQueue: BridgeAudioQueue | undefined;
  const bridgeDiagnostics = createBridgeDiagnostics({
    config,
    logPrefix: LOG_PREFIX,
    signal,
    shutdownSignal,
    getPendingAudioUtterances: () => bridgeAudioQueue?.getPendingCount() ?? 0,
    getLatestObservation: () => latestObservation,
    setLatestObservation: (observation) => { latestObservation = observation; },
  });
  const { window: diagnostics, recordEvent: diagnosticEvent, recordVisual, recordFreestyleMovement } = bridgeDiagnostics;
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
    let connectionFailure: unknown;
    let pendingSensorState: Record<string, unknown> | undefined;
    let observedSensorFlush: Promise<void> | undefined;
    const flushSensorState = createCoalescedTaskRunner(async () => {
      const current = pendingSensorState;
      pendingSensorState = undefined;
      if (current && !localAbort.signal.aborted) {
        await postJson(config, '/api/environment-bridge/telemetry', current, localAbort.signal);
      }
    });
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

    const actionDispatcher = createBridgeActionDispatcher({
      config,
      protocolVersion: PROTOCOL_VERSION,
      websocket,
      localAbortSignal: localAbort.signal,
      shutdownSignal,
      diagnostics,
      recordEvent: diagnosticEvent,
      getSessionId: () => bridgeDiagnostics.getSessionId(),
      getLatestObservation: () => latestObservation,
      sendMessage,
      onFatalError: (error) => {
        connectionFailure = error;
        websocket.close(1011, 'steering receipt delivery failed');
      },
    });
    cancelActiveContinuousMovesOnShutdown = actionDispatcher.cancelActiveContinuousMovesOnShutdown;

    const audioUtteranceQueue = createBridgeAudioQueue({
      config,
      logPrefix: LOG_PREFIX,
      protocolVersion: PROTOCOL_VERSION,
      localAbortSignal: localAbort.signal,
      diagnostics,
      recordEvent: diagnosticEvent,
      setSessionId: (sessionId) => bridgeDiagnostics.setSessionId(sessionId),
      getLatestObservation: () => latestObservation,
      sendMessage,
    });
    bridgeAudioQueue = audioUtteranceQueue;

    bridgeDiagnostics.start();

    sendMessage({
      type: 'bridge.connect',
      version: PROTOCOL_VERSION,
      token: config.adapterToken,
      clientId: 'environment-bridge',
      role: 'coordinator',
    });

    let inboundMessages: SerialTaskQueue | undefined;
    let connectionReady: Promise<void> | undefined;
    await new Promise<void>((resolve, reject) => {
      inboundMessages = createSerialTaskQueue(reject);
      websocket.on('message', (raw: RawData | string, isBinary?: boolean) => {
        const incoming = rawDataBuffer(raw);
        diagnostics.inboundBytes += incoming.length;
        diagnostics.inboundMessages += 1;
        if (websocketMessageIsBinary(raw, isBinary)) {
          audioUtteranceQueue.enqueue(incoming);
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
            ?? ((message.type === 'environment.action.update.result' || message.type === 'environment.protocol_error')
              ? message.actionId
              : undefined);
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
            bridgeDiagnostics.setSessionId(sessionId);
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
                actionDispatcher.sendAction,
                localAbort.signal,
                cancellation => {
                  if (cancellation.cancelScope === 'execution' && typeof cancellation.executionId === 'string' && cancellation.executionId.trim()) {
                    sendMessage({
                      type: 'environment.coarticulation.cancel',
                      version: PROTOCOL_VERSION,
                      sessionId,
                      executionId: cancellation.executionId.trim(),
                    });
                  }
                  sendMessage({ type: 'environment.cancel', version: PROTOCOL_VERSION, ...cancellation });
                },
                request => sendMessage(request),
                ready,
                item => sendMessage({ type: 'environment.text_stream', version: PROTOCOL_VERSION, sessionId, message: item }),
                speech => {
                  const bodyRecord = latestObservation?.state?.body && typeof latestObservation.state.body === 'object'
                    ? latestObservation.state.body as Record<string, unknown>
                    : null;
                  const robotId = typeof bodyRecord?.robotId === 'string' && bodyRecord.robotId.trim()
                    ? bodyRecord.robotId.trim()
                    : undefined;
                  sendMessage({
                    type: 'environment.external_speech',
                    version: PROTOCOL_VERSION,
                    sessionId,
                    ...(robotId ? { robotId } : {}),
                    active: speech.active === true,
                    source: typeof speech.source === 'string' ? speech.source : 'browser-tts',
                    timestamp: typeof speech.timestamp === 'string' ? speech.timestamp : new Date().toISOString(),
                    ...(typeof speech.durationMs === 'number' ? { durationMs: speech.durationMs } : {}),
                    ...(typeof speech.utteranceId === 'string' && speech.utteranceId.trim()
                      ? { utteranceId: speech.utteranceId.trim() }
                      : {}),
                    ...(typeof speech.executionId === 'string' && speech.executionId.trim()
                      ? { executionId: speech.executionId.trim() }
                      : {}),
                  });
                },
                coart => {
                  const msg = buildAdapterCoarticulationMessage(PROTOCOL_VERSION, sessionId, latestObservation, coart);
                  if (msg) sendMessage(msg);
                },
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
              bridgeDiagnostics.setSessionId(receivedObservation.sessionId);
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
              const admitted = typeof obsResult?.acknowledged === 'boolean'
                ? obsResult.acknowledged
                : obsResult?.graphQueued !== false;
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
            await actionDispatcher.handleActionUpdateResult(message);
            return;
          }
          if (message.type === 'environment.protocol_error') {
            await actionDispatcher.handleProtocolError(message);
            return;
          }
          if (message.type === 'environment.telemetry') {
            bridgeDiagnostics.handleTelemetryMessage(message);
            return;
          }
          if (message.type === 'environment.feedback') {
            const feedback = message.feedback;
            if (feedback && typeof feedback === 'object') {
              const receivedFeedback = feedback as unknown as EnvironmentFeedback;
              actionDispatcher.markFeedbackReceived(receivedFeedback);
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
    await actionDispatcher.drainOnDisconnect();
    bridgeDiagnostics.stop();
    await bridgeAudioQueue?.drain();
    await bridgeDiagnostics.flushFinal();
    await actionStream;
    if (connectionFailure) throw connectionFailure;
  } finally {
    detachHeartbeat?.();
    bridgeDiagnostics.stop();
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
    const additional = (config.additionalEndpoints ?? []).map(url => ({ url, tier: 2 }));
    const useMdns = config.mdnsDiscovery === true && Boolean(config.mdnsService);
    await runBodyConnection({
      endpoints: [{ url: config.adapterUrl, tier: 0 }, ...additional],
      token: config.adapterToken,
      discoverEndpoints: useMdns
        ? discoverySignal => discoverMdnsBridgeEndpoints({
          serviceType: config.mdnsService!,
          primaryAdapterUrl: config.adapterUrl,
          signal: discoverySignal,
        })
        : undefined,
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
