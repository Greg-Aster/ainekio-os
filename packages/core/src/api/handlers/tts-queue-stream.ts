import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler, UnifiedRequest } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  streamResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { validateSession } from '../../sessions.js';
import { systemPaths } from '../../path-builder.js';
import { storageClient } from '../../storage-client.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';
import type { QueueEventListener } from '../../queue/types.js';
import {
  isSupportedTTSProvider,
  resolveEffectiveTTSProvider,
  type TTSDialogueMode,
  type TTSProvider,
} from '../../tts/interface.js';
import {
  claimNextTTS,
  getTTSNotificationPath,
  getTTSQueueState,
  peekTTSQueue,
  interruptTTSQueue,
  TTS_DELIVERY_LEASE_MS,
  updateTTSDelivery,
  type TTSDeliveryAction,
  type TTSInterruptionReason,
} from '../../tts/delivery-queue.js';
import { reportLocalTTSPlaybackState } from '../../tts/local-playback-state.js';

const HEARTBEAT_MS = 15_000;
const VALID_CONSUMER_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const VALID_LEASE_TOKEN = /^[a-zA-Z0-9-]{16,128}$/;
const DELIVERY_ACTIONS = new Set<TTSDeliveryAction>([
  'complete',
  'renew',
  'retry',
  'suppress',
  'interrupt',
]);
const INTERRUPTION_REASONS = new Set<TTSInterruptionReason>([
  'user-input',
  'barge-in',
  'manual-stop',
  'speech-disabled',
]);

interface QueueStreamConnection {
  key: symbol;
  activate: () => void;
}

// A profile has one local playback owner. The newest application shell owns
// playback while older tabs remain connected as standbys instead of entering an
// EventSource reconnect race. Item leases protect any delivery already in flight.
const queueStreamConnections = new Map<string, QueueStreamConnection[]>();

function resolveConfiguredItemProvider(
  username: string,
  mode: TTSDialogueMode,
  source?: string,
  fallback?: TTSProvider,
): TTSProvider | undefined {
  try {
    const profileRead = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'voice.json',
      encoding: 'utf8',
    });
    const profileTts = profileRead.success && typeof profileRead.data === 'string'
      ? (JSON.parse(profileRead.data)?.tts as Record<string, unknown> | undefined)
      : undefined;
    const globalPath = path.join(systemPaths.etc, 'voice.json');
    const globalTts = fs.existsSync(globalPath)
      ? (JSON.parse(fs.readFileSync(globalPath, 'utf8'))?.tts as Record<string, unknown> | undefined)
      : undefined;
    const baseProvider = typeof profileTts?.provider === 'string'
      ? profileTts.provider
      : (typeof globalTts?.provider === 'string' ? globalTts.provider : undefined);
    const innerProvider = typeof profileTts?.innerProvider === 'string'
      ? profileTts.innerProvider
      : (typeof globalTts?.innerProvider === 'string' ? globalTts.innerProvider : undefined);
    const featureProviders = {
      ...(globalTts?.featureProviders && typeof globalTts.featureProviders === 'object' && !Array.isArray(globalTts.featureProviders)
        ? globalTts.featureProviders as Record<string, any>
        : {}),
      ...(profileTts?.featureProviders && typeof profileTts.featureProviders === 'object' && !Array.isArray(profileTts.featureProviders)
        ? profileTts.featureProviders as Record<string, any>
        : {}),
    };
    if (!baseProvider) return fallback;
    const resolved = resolveEffectiveTTSProvider({ provider: baseProvider, innerProvider, featureProviders }, mode, source);
    return isSupportedTTSProvider(resolved) ? resolved : fallback;
  } catch {
    return fallback;
  }
}

function data(type: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (resolved.success && resolved.profileRoot && isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function validateQueueRequestAccess(req: UnifiedRequest) {
  if (!req?.user?.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }
  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot access persistent TTS queue');
  }
  const sessionId = req.sessionId || req.user.sessionId;
  if (sessionId && !validateSession(sessionId)) {
    return unauthorizedResponse('Session expired or revoked');
  }
  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }
  return null;
}

async function* ttsQueueEvents(
  req: UnifiedRequest,
  consumerId: string,
  heartbeatIntervalMs = HEARTBEAT_MS,
): AsyncIterable<string> {
  if (req.signal?.aborted) return;

  const username = req.user.username;
  const sessionId = req.sessionId || req.user.sessionId;
  const notifyPath = getTTSNotificationPath(username);
  const notifyDir = path.dirname(notifyPath);
  const notifyFilename = path.basename(notifyPath);
  const chunks: string[] = [];
  const streamKey = Symbol(`tts-queue:${username}:${consumerId}`);
  let watcher: fs.FSWatcher | null = null;
  let debounceTimer: NodeJS.Immediate | null = null;
  let leaseTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let wake: (() => void) | null = null;
  let closed = false;
  let registered = false;
  let unregister = (): void => {};
  let observedInterruptionRevision = 0;
  let preparedItems = '';

  const push = (chunk: string): void => {
    if (closed) return;
    chunks.push(chunk);
    if (wake) {
      wake();
      wake = null;
    }
  };

  const clearTimers = (): void => {
    if (debounceTimer) clearImmediate(debounceTimer);
    if (leaseTimer) clearTimeout(leaseTimer);
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    debounceTimer = null;
    leaseTimer = null;
    heartbeatTimer = null;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    try {
      watcher?.close();
    } catch {
      // Always finish stream teardown even if watcher close throws.
    }
    watcher = null;
    if (queueSpeechListener) {
      getQueueManager().removeEventListener(queueSpeechListener);
      queueSpeechListener = null;
    }
    unregister();
    if (wake) {
      wake();
      wake = null;
    }
  };

  const onAbort = (): void => {
    chunks.length = 0;
    close();
  };

  const closeWithError = (error: string): void => {
    push(data('error', { error }));
    close();
  };

  const checkStreamAccess = (): string | null => {
    if (sessionId && !validateSession(sessionId)) {
      return 'Session expired or revoked';
    }
    return getProfileLockReason(username);
  };

  const isActiveOwner = (): boolean => (
    queueStreamConnections.get(username)?.at(-1)?.key === streamKey
  );

  let checkQueue = (): void => {};
  let lastRobotSpeechActive: boolean | null = null;
  let queueSpeechListener: QueueEventListener | null = null;
  const syncRobotSpeechState = (): void => {
    if (closed || !isActiveOwner()) return;
    const active = getQueueManager().hasActiveSpeechWork(username);
    if (active !== lastRobotSpeechActive) {
      lastRobotSpeechActive = active;
      push(data('robot_speech', { active }));
    }
  };
  const scheduleQueueCheck = (at: number | null): void => {
    if (leaseTimer) clearTimeout(leaseTimer);
    leaseTimer = null;
    if (at === null || closed || !isActiveOwner()) return;
    const delay = Math.max(50, Math.min(at - Date.now(), 2_147_483_647));
    leaseTimer = setTimeout(checkQueue, delay);
  };

  checkQueue = (): void => {
    if (closed || !isActiveOwner()) return;
    const denial = checkStreamAccess();
    if (denial) {
      closeWithError(denial);
      return;
    }
    try {
      syncRobotSpeechState();
      const state = getTTSQueueState(username);
      if (state.interruptionRevision > observedInterruptionRevision) {
        observedInterruptionRevision = state.interruptionRevision;
        push(data('interrupt', {
          generation: state.generation,
          interruption: state.lastInterruption,
        }));
      }
      const claim = claimNextTTS(username, consumerId);
      // Preparing audio confers no playback lease. Publish queued text, mode, and
      // effective provider to the active consumer while the current utterance keeps its lease.
      const items = peekTTSQueue(username).map(({ id, text, mode, provider, source, generation }) => {
        const effectiveProvider = resolveConfiguredItemProvider(username, mode, source, provider);
        return {
          id,
          text,
          mode,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          source,
          generation,
        };
      });
      const identity = JSON.stringify(items);
      if (identity !== preparedItems) {
        preparedItems = identity;
        push(data('prepare', { items }));
      }
      if (claim.item) {
        const effectiveProvider = resolveConfiguredItemProvider(
          username,
          claim.item.mode,
          claim.item.source,
          claim.item.provider,
        );
        push(data('tts', {
          item: {
            ...claim.item,
            ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          },
        }));
        console.log(`[tts-queue-stream] Leased ${claim.item.id} to ${username}/${consumerId}`);
      }
      scheduleQueueCheck(claim.nextCheckAt);
    } catch (error) {
      if (isProfileLockedError(error)) {
        closeWithError((error as Error).message);
        return;
      }
      console.error('[tts-queue-stream] Failed to claim queued speech:', error);
      push(data('error', { error: 'Failed to claim queued speech' }));
      scheduleQueueCheck(Date.now() + 1_000);
    }
  };

  const scheduleHeartbeat = (): void => {
    if (closed || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setTimeout(() => {
      if (closed) return;
      const denial = checkStreamAccess();
      if (denial) {
        closeWithError(denial);
        return;
      }
      push(data('heartbeat', { timestamp: Date.now() }));
      scheduleHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  };

  const connection: QueueStreamConnection = {
    key: streamKey,
    activate: () => {
      if (closed) return;
      const denial = checkStreamAccess();
      if (denial) {
        closeWithError(denial);
        return;
      }
      push(data('owner', { consumerId }));
      checkQueue();
    },
  };

  unregister = (): void => {
    if (!registered) return;
    registered = false;
    const connections = queueStreamConnections.get(username) ?? [];
    const wasActiveOwner = connections.at(-1)?.key === streamKey;
    const remaining = connections.filter((candidate) => candidate.key !== streamKey);
    if (remaining.length === 0) {
      queueStreamConnections.delete(username);
      return;
    }
    queueStreamConnections.set(username, remaining);
    if (wasActiveOwner) remaining.at(-1)?.activate();
  };

  req.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (req.signal?.aborted) return;

    const initialDenial = checkStreamAccess();
    if (initialDenial) {
      closeWithError(initialDenial);
    } else {
      observedInterruptionRevision = getTTSQueueState(username).interruptionRevision;

      const connections = queueStreamConnections.get(username) ?? [];
      connections.push(connection);
      queueStreamConnections.set(username, connections);
      registered = true;

      fs.mkdirSync(notifyDir, { recursive: true });
      watcher = fs.watch(notifyDir, (_eventType, filename) => {
        if (closed) return;
        const changedName = filename === null || filename === undefined
          ? null
          : typeof filename === 'string'
            ? filename
            : String(filename);
        if ((changedName !== null && changedName !== notifyFilename) || !isActiveOwner()) return;
        if (!debounceTimer) debounceTimer = setImmediate(() => {
          debounceTimer = null;
          checkQueue();
        });
      });
      watcher.on('error', (error) => {
        console.error('[tts-queue-stream] Watcher error:', error);
        push(data('error', { error: 'TTS queue watcher failed' }));
      });

      queueSpeechListener = (event) => {
        if (closed || !isActiveOwner() || event.type === 'task_output') return;
        syncRobotSpeechState();
      };
      getQueueManager().addEventListener(queueSpeechListener);

      push(data('connected', {
        username,
        consumerId,
        leaseDurationMs: TTS_DELIVERY_LEASE_MS,
        active: isActiveOwner(),
        generation: getTTSQueueState(username).generation,
      }));
      scheduleHeartbeat();
      checkQueue();
    }

    while (!closed || chunks.length > 0) {
      while (chunks.length > 0) {
        if (req.signal?.aborted) return;
        yield chunks.shift()!;
      }
      if (!closed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    req.signal?.removeEventListener('abort', onAbort);
    close();
  }
}

export const handleTtsQueueStream: UnifiedHandler = async (req) => {
  const denial = validateQueueRequestAccess(req);
  if (denial) return denial;
  const consumerId = req.query?.consumerId?.trim() ?? '';
  if (!VALID_CONSUMER_ID.test(consumerId)) {
    return badRequestResponse('A valid TTS queue consumerId is required');
  }
  const response = streamResponse(ttsQueueEvents(req, consumerId));
  return {
    ...response,
    headers: {
      ...response.headers,
      'X-Accel-Buffering': 'no',
    },
  };
};

export const handleTtsQueueDelivery: UnifiedHandler = async (req) => {
  const denial = validateQueueRequestAccess(req);
  if (denial) return denial;
  if (req.body?.action === 'playback_state') {
    if (typeof req.body?.active !== 'boolean') {
      return badRequestResponse('A boolean active playback state is required');
    }
    const timestamp = typeof req.body?.timestamp === 'string' || typeof req.body?.timestamp === 'number'
      ? req.body.timestamp
      : undefined;
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId.trim() : undefined;
    reportLocalTTSPlaybackState(req.user.username, {
      active: req.body.active,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(requestId ? { requestId } : {}),
    });
    return successResponse({
      accepted: true,
      state: req.body.active ? 'playing' : 'stopped',
    });
  }
  const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId.trim() : '';
  const leaseToken = typeof req.body?.leaseToken === 'string' ? req.body.leaseToken.trim() : '';
  const action = req.body?.action as TTSDeliveryAction | undefined;

  // Queue IDs are opaque (including durable graph effect IDs), not path names.
  if (!itemId) return badRequestResponse('A valid TTS itemId is required');
  if (!VALID_LEASE_TOKEN.test(leaseToken)) return badRequestResponse('A valid TTS leaseToken is required');
  if (!action || !DELIVERY_ACTIONS.has(action)) {
    return badRequestResponse('A valid TTS delivery action is required');
  }

  const result = updateTTSDelivery(
    req.user.username,
    itemId,
    leaseToken,
    action,
  );
  if (result.state === 'missing') return errorResponse('TTS queue item no longer exists', 404);
  if (result.state === 'lease-mismatch') return errorResponse('TTS delivery lease is no longer owned', 409);
  return successResponse(result);
};

export const handleTtsQueueInterrupt: UnifiedHandler = async (req) => {
  const denial = validateQueueRequestAccess(req);
  if (denial) return denial;
  const reason = req.body?.reason as TTSInterruptionReason | undefined;
  if (!reason || !INTERRUPTION_REASONS.has(reason)) {
    return badRequestResponse('A valid TTS interruption reason is required');
  }

  const advanceGeneration = reason === 'speech-disabled'
    || reason === 'manual-stop'
    || reason === 'barge-in';
  const result = interruptTTSQueue(req.user.username, reason, { advanceGeneration });
  if (!result) return errorResponse('TTS interruption requires an authenticated profile', 400);
  return successResponse(result);
};
