<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { apiEventSource, apiFetch } from '../lib/client/api-config';
  import {
    assistantSpeechPreference,
    connectAssistantSpeechPreferenceSync,
    createClientId,
    ensureAssistantSpeechPreferenceLoaded,
    readAssistantSpeechEnabled,
    userKeyForSpeechPreference,
  } from '../lib/client/assistant-speech-preference';
  import { currentUserStore } from '../stores/navigation';
  import { normalizeTextForSpeech, useTTS, type PreparedSpeech } from '../lib/client/composables/useTTS';

  type TTSQueueItem = {
    id?: string;
    text?: string;
    mode?: string;
    source?: string;
    generation?: number;
    leaseToken?: string;
    leaseExpiresAt?: number;
  };

  const ttsApi = useTTS();
  let queueStream: EventSource | null = null;
  const preparations = new Map<string, PreparedSpeech>();
  let playbackQueue = Promise.resolve();
  let mounted = false;
  let consumerId = '';
  let leaseDurationMs = 20_000;
  let queueGeneration = 0;
  let activeDeliveryId = '';
  let unlockAttempt: Promise<boolean> | null = null;
  let authBlocked = false;
  let authProbeInFlight = false;
  let releasePreferenceSync: (() => void) | null = null;
  let unsubscribeSpeechPref: (() => void) | null = null;
  let unsubscribeUser: (() => void) | null = null;
  const queueInterruptedDeliveries = new Set<string>();

  type DeliveryAction = 'complete' | 'renew' | 'retry' | 'suppress' | 'interrupt';

  function stopQueueOnAuthFailure(): void {
    authBlocked = true;
    queueStream?.close();
    queueStream = null;
    ttsApi.setExternalSpeechActive?.(false);
    removeAudioUnlockListeners();
    cancelPreparations();
    if (activeDeliveryId) {
      queueInterruptedDeliveries.add(activeDeliveryId);
      ttsApi.interruptPlaybackRequest(activeDeliveryId, 'interrupted');
    }
  }

  async function updateDelivery(item: TTSQueueItem, action: DeliveryAction): Promise<boolean> {
    if (!item.id || !item.leaseToken) return false;
    try {
      const response = await apiFetch('/api/tts-queue-delivery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemId: item.id,
          leaseToken: item.leaseToken,
          action,
        }),
      });
      if (response.status === 401 || response.status === 403) {
        console.warn(`[tts-queue] Session unauthenticated (${response.status}); stopping queue consumer`);
        stopQueueOnAuthFailure();
        return false;
      }
      if (!response.ok) {
        console.warn(`[tts-queue] Delivery ${action} rejected for ${item.id} (${response.status})`);
        return false;
      }
      return true;
    } catch (error) {
      console.warn(`[tts-queue] Delivery ${action} failed for ${item.id}:`, error);
      return false;
    }
  }

  function cancelPreparations(): void {
    for (const prepared of preparations.values()) prepared.cancel();
    preparations.clear();
  }

  function prepareItems(items: TTSQueueItem[]): void {
    const admitted = new Set(items.map(item => item.id));
    for (const [id, prepared] of preparations) {
      if (!admitted.has(id) && id !== activeDeliveryId) {
        prepared.cancel();
        preparations.delete(id);
      }
    }
    for (const item of items) {
      if (!item.id || !item.text || preparations.has(item.id)) continue;
      if (!normalizeTextForSpeech(item.text)) continue;
      if (!readAssistantSpeechEnabled()) continue;
      if (typeof item.generation === 'number' && item.generation < queueGeneration) continue;
      preparations.set(item.id, ttsApi.prepareSpeech(item.text, {
        source: item.source || item.mode, requestId: item.id,
      }));
    }
  }

  async function playAdmittedItem(item: TTSQueueItem): Promise<void> {
    const text = item.text?.trim();
    const source = item.source || item.mode || 'unknown';

    if (typeof item.generation === 'number' && item.generation < queueGeneration) {
      console.log(`[tts-queue] Skipping superseded delivery ${item.id}`);
      return;
    }

    if (!mounted || !text || !item.id || !item.leaseToken) {
      console.warn(`[tts-queue] Cannot play an invalid or unmounted delivery from ${source}`);
      return;
    }

    if (!normalizeTextForSpeech(text)) {
      await updateDelivery(item, 'complete');
      return;
    }

    if (typeof ensureAssistantSpeechPreferenceLoaded === 'function') {
      await ensureAssistantSpeechPreferenceLoaded();
      if (!mounted) return;
    }

    if (!readAssistantSpeechEnabled()) {
      console.log(`[tts-queue] Suppressing admitted item from ${source} (speech disabled)`);
      await updateDelivery(item, 'suppress');
      return;
    }

    activeDeliveryId = item.id;
    const audioUnlocked = await ttsApi.ensureAudioUnlocked();
    if (!audioUnlocked) {
      console.warn(`[tts-queue] Deferring ${item.id} until browser audio is unlocked`);
      await updateDelivery(item, 'retry');
      if (mounted) pauseQueueUntilAudioUnlocked();
      queueInterruptedDeliveries.delete(item.id);
      if (activeDeliveryId === item.id) activeDeliveryId = '';
      return;
    }

    let renewInFlight = false;
    const renewLease = async (): Promise<void> => {
      if (renewInFlight || !mounted) return;
      renewInFlight = true;
      try {
        await updateDelivery(item, 'renew');
      } finally {
        renewInFlight = false;
      }
    };
    const renewInterval = window.setInterval(
      () => void renewLease(),
      Math.max(2_000, Math.floor(leaseDurationMs / 3)),
    );

    try {
      console.log(`[tts-queue] Playing node-admitted item from ${source} (${text.length} chars)`);
      if (!mounted) return;
      if (
        queueInterruptedDeliveries.delete(item.id)
        || (typeof item.generation === 'number' && item.generation < queueGeneration)
      ) return;
      if (!readAssistantSpeechEnabled()) {
        await updateDelivery(item, 'suppress');
        return;
      }
      const outcome = await ttsApi.speak(text, { source, requestId: item.id, prepared: preparations.get(item.id) });
      if (!mounted) return;
      if (queueInterruptedDeliveries.delete(item.id)) return;
      const action: DeliveryAction = outcome === 'completed'
        ? 'complete'
        : outcome === 'interrupted'
          ? 'interrupt'
          : outcome === 'suppressed'
            ? 'suppress'
            : 'retry';
      await updateDelivery(item, action);
    } catch (error) {
      const wasInterrupted = queueInterruptedDeliveries.delete(item.id);
      if (!wasInterrupted) {
        console.warn(`[tts-queue] Playback failed for ${source}:`, error);
        if (mounted) await updateDelivery(item, 'retry');
      }
    } finally {
      queueInterruptedDeliveries.delete(item.id);
      if (activeDeliveryId === item.id) activeDeliveryId = '';
      preparations.get(item.id)?.cancel();
      preparations.delete(item.id);
      window.clearInterval(renewInterval);
    }
  }

  function enqueueItems(items: TTSQueueItem[]): void {
    for (const item of items) {
      playbackQueue = playbackQueue.then(() => playAdmittedItem(item));
    }
  }

  function connectQueueStream(): void {
    if (queueStream || (typeof authBlocked !== 'undefined' && authBlocked)) return;

    console.log('[tts-queue] Connecting app-level TTS queue stream');
    queueStream = apiEventSource(`/api/tts-queue-stream?consumerId=${encodeURIComponent(consumerId)}`);
    queueStream.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'connected') {
          if (typeof data.leaseDurationMs === 'number') {
            leaseDurationMs = data.leaseDurationMs;
          }
          if (typeof data.generation === 'number') {
            if (data.generation > queueGeneration) cancelPreparations();
            if (data.generation > queueGeneration && activeDeliveryId) {
              queueInterruptedDeliveries.add(activeDeliveryId);
              ttsApi.interruptPlaybackRequest(activeDeliveryId, 'interrupted');
            }
            queueGeneration = Math.max(queueGeneration, data.generation);
          }
          return;
        }
        if (data.type === 'heartbeat') return;
        if (data.type === 'robot_speech') {
          ttsApi.setExternalSpeechActive?.(Boolean(data.active));
          return;
        }
        if (data.type === 'prepare') {
          prepareItems(data.items ?? []);
          return;
        }
        if (data.type === 'interrupt') {
          if (typeof data.generation === 'number') {
            queueGeneration = Math.max(queueGeneration, data.generation);
          }
          cancelPreparations();
          console.log('[tts-queue] Interrupting superseded playback', data.interruption);
          if (activeDeliveryId) {
            queueInterruptedDeliveries.add(activeDeliveryId);
            ttsApi.interruptPlaybackRequest(activeDeliveryId, 'interrupted');
          }
          return;
        }
        if (data.type === 'error') {
          if (data.status === 401 || data.status === 403) {
            console.warn(`[tts-queue] Queue stream auth error (${data.status}); stopping retries`);
            stopQueueOnAuthFailure();
            return;
          }
          console.error('[tts-queue] Queue reported an error:', data.error);
          return;
        }
        if (data.type === 'tts' && data.item) {
          enqueueItems([data.item]);
        }
      } catch (error) {
        console.error('[tts-queue] Could not parse queue event:', error);
      }
    };
    queueStream.onerror = (error) => {
      console.warn('[tts-queue] Queue connection interrupted; waiting for reconnect', error);
      if (typeof mounted === 'undefined' || !mounted || typeof apiFetch !== 'function') return;
      if (authBlocked || authProbeInFlight) return;
      const streamClosed = typeof EventSource !== 'undefined' && queueStream?.readyState === EventSource.CLOSED;
      authProbeInFlight = true;
      void apiFetch('/api/voice-settings', { cache: 'no-store' })
        .then((response) => {
          if (response.status === 401 || response.status === 403) {
            console.warn(`[tts-queue] Session expired (${response.status}); closing queue stream`);
            stopQueueOnAuthFailure();
          } else if (streamClosed && queueStream) {
            queueStream.close();
            queueStream = null;
          }
        })
        .catch(() => {
          if (streamClosed && queueStream) {
            queueStream.close();
            queueStream = null;
          }
        })
        .finally(() => {
          authProbeInFlight = false;
        });
    };
  }

  function removeAudioUnlockListeners(): void {
    window.removeEventListener('pointerdown', requestAudioUnlock, { capture: true });
    window.removeEventListener('keydown', requestAudioUnlock, { capture: true });
  }

  function armAudioUnlockListeners(): void {
    window.addEventListener('pointerdown', requestAudioUnlock, { capture: true });
    window.addEventListener('keydown', requestAudioUnlock, { capture: true });
  }

  function pauseQueueUntilAudioUnlocked(): void {
    queueStream?.close();
    queueStream = null;
    cancelPreparations();
    armAudioUnlockListeners();
  }

  async function enableQueuePlayback(): Promise<boolean> {
    if (!mounted || authBlocked) return false;
    if (unlockAttempt) return unlockAttempt;

    unlockAttempt = (async () => {
      const unlocked = await ttsApi.ensureAudioUnlocked();
      if (!mounted || authBlocked || !unlocked) return false;
      removeAudioUnlockListeners();
      connectQueueStream();
      return true;
    })();

    try {
      return await unlockAttempt;
    } finally {
      unlockAttempt = null;
    }
  }

  function requestAudioUnlock(): void {
    void enableQueuePlayback();
  }

  function handleAuthFailure(): void {
    stopQueueOnAuthFailure();
  }

  onMount(() => {
    mounted = true;
    authBlocked = false;
    const id = typeof createClientId === 'function' ? createClientId() : crypto.randomUUID();
    consumerId = `tts-client-${id}`;

    if (typeof connectAssistantSpeechPreferenceSync === 'function') {
      releasePreferenceSync = connectAssistantSpeechPreferenceSync();
    }
    if (typeof assistantSpeechPreference !== 'undefined' && assistantSpeechPreference?.subscribe) {
      unsubscribeSpeechPref = assistantSpeechPreference.subscribe(() => {
        if (!readAssistantSpeechEnabled()) {
          cancelPreparations();
        }
      });
    }
    if (typeof currentUserStore !== 'undefined' && currentUserStore?.subscribe && typeof userKeyForSpeechPreference === 'function') {
      let lastUserKey: string | null | undefined;
      unsubscribeUser = currentUserStore.subscribe((user) => {
        const nextUserKey = userKeyForSpeechPreference(user);
        if (lastUserKey === undefined) {
          lastUserKey = nextUserKey;
          return;
        }
        if (nextUserKey === lastUserKey) return;
        lastUserKey = nextUserKey;
        if (nextUserKey === null) {
          stopQueueOnAuthFailure();
          return;
        }
        authBlocked = false;
        queueGeneration = 0;
        cancelPreparations();
        queueStream?.close();
        queueStream = null;
        if (mounted) {
          armAudioUnlockListeners();
          void enableQueuePlayback();
        }
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('mh:api-auth-failure', handleAuthFailure);
    }

    armAudioUnlockListeners();
    // Browsers with autoplay permission connect immediately. Others retain
    // queued speech without leasing it until the first application gesture.
    void enableQueuePlayback();
  });

  onDestroy(() => {
    mounted = false;
    releasePreferenceSync?.();
    releasePreferenceSync = null;
    unsubscribeSpeechPref?.();
    unsubscribeSpeechPref = null;
    unsubscribeUser?.();
    unsubscribeUser = null;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('mh:api-auth-failure', handleAuthFailure);
    }
    queueStream?.close();
    queueStream = null;
    removeAudioUnlockListeners();
    cancelPreparations();
    ttsApi.cleanup();
  });
</script>
