import WebSocket from 'ws';
import { claimRobotSpeech } from '@metahuman/core';
import {
  environmentActionHasEnded,
  mergeEnvironmentActionTiming,
  type EnvironmentFeedback,
  type EnvironmentObservation,
} from '@metahuman/core/environment-interface';
import type { DiagnosticEvent, DiagnosticWindow } from './bridge-diagnostics.js';
import { postJson, type BridgeConfig } from './core-transport.js';
import { encodeRobotSpeechMessage } from './speech-transport.js';

const MAX_MOVEMENT_UPDATES = 128;
const MOVEMENT_UPDATE_RECEIPT_TIMEOUT_MS = 5_000;
const MOVEMENT_UPDATE_UNKNOWN_TTL_MS = 60_000;
const SHUTDOWN_CANCEL_FLUSH_TIMEOUT_MS = 250;

export interface BridgeActionDispatcherParams {
  config: BridgeConfig;
  protocolVersion: number;
  websocket: WebSocket;
  localAbortSignal: AbortSignal;
  shutdownSignal: AbortSignal;
  diagnostics: DiagnosticWindow;
  recordEvent: (event: DiagnosticEvent) => void;
  getSessionId: () => string;
  getLatestObservation: () => EnvironmentObservation | undefined;
  sendMessage: (message: Record<string, unknown>, requireOpen?: boolean) => void;
  onFatalError: (error: unknown) => void;
}

export interface BridgeActionDispatcher {
  sendAction: (action: Record<string, unknown>) => Promise<void>;
  cancelActiveContinuousMovesOnShutdown: () => Promise<void>;
  handleActionUpdateResult: (message: Record<string, unknown>) => Promise<void>;
  handleProtocolError: (message: Record<string, unknown>) => Promise<void>;
  markFeedbackReceived: (feedback: EnvironmentFeedback) => void;
  drainOnDisconnect: () => Promise<void>;
}

export function createBridgeActionDispatcher(params: BridgeActionDispatcherParams): BridgeActionDispatcher {
  const awaitingAdapterAcceptance = new Set<string>();
  const activeContinuousMoves = new Map<string, { actionId: string; sessionId: string; bodyLease?: unknown }>();

  const cancelActiveContinuousMovesOnShutdown = async () => {
    if (params.websocket.readyState !== WebSocket.OPEN || activeContinuousMoves.size === 0) return;
    const now = Date.now();
    const moves = [...activeContinuousMoves.values()];
    activeContinuousMoves.clear();
    const sends = moves.map(move => {
      const payload = {
        type: 'environment.cancel',
        version: params.protocolVersion,
        sessionId: move.sessionId || params.getSessionId(),
        actionId: move.actionId,
        cancellationId: `${move.actionId}:bridge-shutdown:${now}`,
        ...(move.bodyLease !== undefined ? { bodyLease: move.bodyLease } : {}),
        reason: 'MetaHuman Environment Bridge shutting down',
      };
      const encoded = JSON.stringify(payload);
      params.diagnostics.outboundBytes += Buffer.byteLength(encoded);
      params.diagnostics.outboundMessages += 1;
      return new Promise<void>(resolve => {
        try {
          params.websocket.send(encoded, () => resolve());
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
    await postJson(params.config, '/api/environment-bridge/action-result', {
      id: `delivery-feedback-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      type: stage === 'prepare' ? 'failed' : 'outcome_unknown',
      message,
      actionId,
      data: { producer: 'environment-bridge', delivery: {
        stage, outcome: stage === 'prepare' ? 'not_sent' : 'unknown',
      } },
    }, AbortSignal.any([params.shutdownSignal, AbortSignal.timeout(4_000)]));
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
      const state = params.getLatestObservation()?.state;
      const owner = state?.activeMovementUpdates as Record<string, unknown> | undefined;
      const key = `${update.actionId}:${update.revision}`;
      const pending: PendingMovementUpdate = { key, requestId: actionId, sessionId: action.sessionId, unknown: false };
      if (owner?.version !== 1 || owner.available !== true) {
        await reportActionDelivery(actionId, 'Active steering v1 is unsupported or unavailable on this body session', 'prepare');
        return;
      }
      if (params.websocket.readyState !== WebSocket.OPEN) {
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
          params.onFatalError(error);
          params.websocket.close(1011, 'steering receipt delivery failed');
        });
      }, MOVEMENT_UPDATE_RECEIPT_TIMEOUT_MS);
      try {
        params.sendMessage({ type: 'environment.action.update', version: 1, sessionId: action.sessionId,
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
      if (params.websocket.readyState !== WebSocket.OPEN) {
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
            : params.getSessionId(),
          bodyLease: action.bodyLease,
        });
      }
      try {
        params.sendMessage({
          type: 'environment.action',
          version: params.protocolVersion,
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
    const actionMeta = action.metadata && typeof action.metadata === 'object' && !Array.isArray(action.metadata)
      ? action.metadata as Record<string, unknown>
      : undefined;
    const speechFormat = actionMeta?.speechFormat;
    const inlineKiolecBase64 = speechFormat === 'kiolec_v2' && typeof actionMeta?.speechKiolecBase64 === 'string'
      ? actionMeta.speechKiolecBase64
      : undefined;
    if (speechFormat === 'kiolec_v2' && !inlineKiolecBase64 && !artifactId.startsWith('klc2:')) {
      if (actionId) {
        awaitingAdapterAcceptance.delete(actionId);
        await reportActionDelivery(actionId, 'robot kiolec_v2 speech payload is unavailable', 'prepare');
      }
      return;
    }
    const artifact = artifactId
      ? (inlineKiolecBase64 !== undefined
          ? claimRobotSpeech(artifactId, inlineKiolecBase64)
          : claimRobotSpeech(artifactId))
      : null;
    if (!actionId || !artifact) {
      if (actionId) {
        awaitingAdapterAcceptance.delete(actionId);
        await reportActionDelivery(actionId, 'robot speech artifact is unavailable', 'prepare');
      }
      return;
    }

    let sending = false;
    try {
      const speechText = typeof actionMeta?.speechText === 'string'
        ? actionMeta.speechText
        : undefined;
      const speechUtteranceId = typeof actionMeta?.speechUtteranceId === 'string'
        ? actionMeta.speechUtteranceId
        : undefined;
      const speechExecutionId = typeof actionMeta?.speechExecutionId === 'string'
        ? actionMeta.speechExecutionId
        : undefined;
      const speechBeatIndex = typeof actionMeta?.speechBeatIndex === 'number' && Number.isInteger(actionMeta.speechBeatIndex)
        ? actionMeta.speechBeatIndex
        : undefined;
      const speechChunkIndex = typeof actionMeta?.speechChunkIndex === 'number' && Number.isInteger(actionMeta.speechChunkIndex)
        ? actionMeta.speechChunkIndex
        : undefined;
      const speechChunkCount = typeof actionMeta?.speechChunkCount === 'number' && Number.isInteger(actionMeta.speechChunkCount)
        ? actionMeta.speechChunkCount
        : undefined;
      const packet = encodeRobotSpeechMessage({
        sessionId: params.getSessionId() || String(action.sessionId || ''),
        actionId,
        durationMs,
        artifact,
        ...(speechText ? { text: speechText } : {}),
        ...(speechUtteranceId ? { utteranceId: speechUtteranceId } : {}),
        ...(speechExecutionId ? { executionId: speechExecutionId } : {}),
        ...(speechBeatIndex !== undefined ? { beatIndex: speechBeatIndex } : {}),
        ...(speechChunkIndex !== undefined ? { chunkIndex: speechChunkIndex } : {}),
        ...(speechChunkCount !== undefined ? { chunkCount: speechChunkCount } : {}),
      });
      if (params.websocket.readyState !== WebSocket.OPEN) {
        throw new Error('Environment adapter socket is not open');
      }
      sending = true;
      await new Promise<void>((resolve, reject) => {
        params.websocket.send(packet, error => error ? reject(error) : resolve());
      });
      params.diagnostics.outboundBytes += packet.length;
      params.diagnostics.outboundMessages += 1;
      const payloadBytes = artifact.format === 'kiolec_v2' && artifact.kiolec
        ? artifact.kiolec.length
        : artifact.pcm.length;
      params.recordEvent({
        timestamp: new Date().toISOString(),
        kind: 'speech.render',
        bytes: payloadBytes,
        status: 'dispatched',
        message: actionId,
      });
    } catch (error) {
      awaitingAdapterAcceptance.delete(actionId);
      await reportActionDelivery(actionId, (error as Error).message, sending ? 'send' : 'prepare');
    }
  };

  const handleActionUpdateResult = async (message: Record<string, unknown>) => {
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
      await postJson(params.config, '/api/environment-bridge/action-result', {
        id: `update:${pending.requestId}:${message.status}`, timestamp: message.timestamp,
        type: message.status === 'acknowledged' ? 'completed' : message.status === 'outcome_unknown' ? 'outcome_unknown' : 'rejected',
        actionId: pending.requestId, message: message.message, data: { movementUpdate: message },
      }, params.localAbortSignal);
    } else if (pending) {
      await uncertainUpdate(pending, 'Invalid or mismatched steering v1 reply; delivery remains uncertain');
    }
  };

  const handleProtocolError = async (message: Record<string, unknown>) => {
    const actionId = typeof message.actionId === 'string' ? message.actionId.trim() : '';
    const errorMessage = typeof message.message === 'string' && message.message.trim()
      ? message.message.trim()
      : 'Environment adapter reported a protocol error';
    const timestamp = typeof message.timestamp === 'string' && message.timestamp.trim()
      ? message.timestamp.trim()
      : new Date().toISOString();
    params.recordEvent({
      timestamp,
      kind: 'protocol.error',
      status: 'rejected',
      message: actionId ? `${actionId}: ${errorMessage}` : errorMessage,
    });
    if (!actionId) return;
    const wasAwaitingAcceptance = awaitingAdapterAcceptance.delete(actionId);
    if (!wasAwaitingAcceptance) return;
    activeContinuousMoves.delete(actionId);
    await postJson(params.config, '/api/environment-bridge/action-result', {
      id: `protocol-error:${actionId}:${Date.now()}`,
      timestamp,
      type: 'rejected',
      message: errorMessage,
      actionId,
      data: {
        producer: 'environment-bridge',
        protocolError: true,
        ...(typeof message.version === 'number' ? { version: message.version } : {}),
      },
    }, params.localAbortSignal);
  };

  const markFeedbackReceived = (receivedFeedback: EnvironmentFeedback) => {
    if (receivedFeedback.actionId) {
      if (environmentActionHasEnded(receivedFeedback)) {
        activeContinuousMoves.delete(receivedFeedback.actionId);
      }
      awaitingAdapterAcceptance.delete(receivedFeedback.actionId);
    }
  };

  const drainOnDisconnect = async () => {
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
  };

  return {
    sendAction,
    cancelActiveContinuousMovesOnShutdown,
    handleActionUpdateResult,
    handleProtocolError,
    markFeedbackReceived,
    drainOnDisconnect,
  };
}
