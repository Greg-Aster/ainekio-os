/**
 * Microphone Audio Route Hot-Swap Controller
 *
 * Watches for media device changes and track-ended events, debounces checks,
 * and triggers VAD session rebinding when the active hardware input disappears
 * or a preferred headset becomes available.
 */

import {
  DEVICE_HOT_SWAP_DEBOUNCE_MS,
  TRACK_ENDED_HOT_SWAP_DEBOUNCE_MS,
  enumerateAudioInputsSafe,
  findPreferredHeadsetInput,
  isHeadsetAudioLabel,
  isVirtualMonitorAudioLabel,
} from './microphone-audio-utils';

export type ActiveSessionMode = 'none' | 'dictation' | 'conversation';

export interface HotSwapControllerDeps {
  isCleanedUp: () => boolean;
  isComponentMounted: () => boolean;
  isStartInProgress: () => boolean;
  getActiveSessionMode: () => ActiveSessionMode;
  getSessionToken: () => number;
  getActiveStream: () => MediaStream | null;
  getPendingTurnSegments: () => Float32Array[];
  scheduleTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTrackedTimer: (id: ReturnType<typeof setTimeout> | null) => null;
  onRebind: (mode: 'dictation' | 'conversation', preservedSegments: Float32Array[]) => Promise<void>;
}

export function createHotSwapController(deps: HotSwapControllerDeps) {
  let detachActiveTrackEnded: (() => void) | null = null;
  let deviceChangeListenerAttached = false;
  let hotSwapDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingHotSwapAfterStart = false;
  let pendingHotSwapForce = false;

  function clearActiveTrackEndedListener(): void {
    if (detachActiveTrackEnded) {
      const detach = detachActiveTrackEnded;
      detachActiveTrackEnded = null;
      try {
        detach();
      } catch {}
    }
  }

  async function shouldRebindAudioRoute(forceRebind: boolean): Promise<boolean> {
    if (deps.isCleanedUp() || !deps.isComponentMounted() || deps.getActiveSessionMode() === 'none') return false;
    if (deps.isStartInProgress()) {
      pendingHotSwapAfterStart = true;
      pendingHotSwapForce = pendingHotSwapForce || forceRebind;
      return false;
    }

    const currentTrack = deps.getActiveStream()?.getAudioTracks?.()[0];
    if (forceRebind || !currentTrack || currentTrack.readyState === 'ended') {
      return true;
    }

    const checkToken = deps.getSessionToken();
    const audioInputs = await enumerateAudioInputsSafe();
    if (
      deps.isCleanedUp() ||
      !deps.isComponentMounted() ||
      deps.getActiveSessionMode() === 'none' ||
      deps.isStartInProgress() ||
      checkToken !== deps.getSessionToken()
    ) {
      return false;
    }

    const hardwareInputs = audioInputs.filter((d) => !isVirtualMonitorAudioLabel(d.label ?? ''));
    const currentDeviceId = currentTrack?.getSettings?.()?.deviceId;
    const currentDeviceMissing =
      Boolean(currentDeviceId) &&
      currentDeviceId !== 'default' &&
      currentDeviceId !== 'communications' &&
      hardwareInputs.some((d) => Boolean(d.deviceId)) &&
      !hardwareInputs.some((d) => d.deviceId === currentDeviceId);
    const headsetAppearedWhileOnBuiltIn =
      !isHeadsetAudioLabel(currentTrack?.label ?? '') &&
      Boolean(findPreferredHeadsetInput(hardwareInputs));

    return currentDeviceMissing || headsetAppearedWhileOnBuiltIn;
  }

  function scheduleHotSwapCheck(forceRebind: boolean, delayMs: number): void {
    if (deps.isCleanedUp() || !deps.isComponentMounted() || deps.getActiveSessionMode() === 'none') return;
    if (forceRebind) {
      pendingHotSwapForce = true;
    }
    hotSwapDebounceTimer = deps.clearTrackedTimer(hotSwapDebounceTimer);
    hotSwapDebounceTimer = deps.scheduleTimer(() => {
      hotSwapDebounceTimer = null;
      const force = pendingHotSwapForce;
      pendingHotSwapForce = false;
      void (async () => {
        const shouldRebind = await shouldRebindAudioRoute(force);
        const modeToRestore = deps.getActiveSessionMode();
        if (shouldRebind && modeToRestore !== 'none') {
          await deps.onRebind(modeToRestore, deps.getPendingTurnSegments().slice());
        }
      })();
    }, delayMs);
  }

  function handleMediaDevicesChanged(): void {
    scheduleHotSwapCheck(false, DEVICE_HOT_SWAP_DEBOUNCE_MS);
  }

  function ensureDeviceChangeListener(): void {
    if (
      deviceChangeListenerAttached ||
      deps.isCleanedUp() ||
      typeof navigator === 'undefined' ||
      typeof navigator.mediaDevices?.addEventListener !== 'function'
    ) {
      return;
    }
    navigator.mediaDevices.addEventListener('devicechange', handleMediaDevicesChanged);
    deviceChangeListenerAttached = true;
  }

  function removeDeviceChangeListener(): void {
    if (!deviceChangeListenerAttached) return;
    deviceChangeListenerAttached = false;
    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.removeEventListener === 'function') {
      try {
        navigator.mediaDevices.removeEventListener('devicechange', handleMediaDevicesChanged);
      } catch {}
    }
  }

  function attachTrackEndedHotSwap(stream: MediaStream, expectedToken: number): void {
    clearActiveTrackEndedListener();
    const track = stream.getAudioTracks?.()[0];
    if (!track) return;

    const onEnded = () => {
      if (deps.isCleanedUp() || expectedToken !== deps.getSessionToken() || deps.getActiveSessionMode() === 'none') {
        return;
      }
      scheduleHotSwapCheck(true, TRACK_ENDED_HOT_SWAP_DEBOUNCE_MS);
    };

    if (typeof track.addEventListener === 'function') {
      track.addEventListener('ended', onEnded);
      detachActiveTrackEnded = () => {
        if (typeof track.removeEventListener === 'function') {
          track.removeEventListener('ended', onEnded);
        }
      };
    } else if ('onended' in track) {
      const prev = track.onended;
      track.onended = onEnded;
      detachActiveTrackEnded = () => {
        if (track.onended === onEnded) {
          track.onended = prev ?? null;
        }
      };
    }
  }

  function reset(keepDeviceListener = false): void {
    clearActiveTrackEndedListener();
    if (!keepDeviceListener) {
      hotSwapDebounceTimer = deps.clearTrackedTimer(hotSwapDebounceTimer);
      pendingHotSwapAfterStart = false;
      pendingHotSwapForce = false;
      removeDeviceChangeListener();
    }
  }

  function clearTimerRef(): void {
    hotSwapDebounceTimer = null;
  }

  function flushPendingAfterStart(): void {
    if (pendingHotSwapAfterStart && !deps.isCleanedUp() && deps.isComponentMounted() && deps.getActiveSessionMode() !== 'none') {
      const force = pendingHotSwapForce;
      pendingHotSwapAfterStart = false;
      pendingHotSwapForce = false;
      scheduleHotSwapCheck(force, DEVICE_HOT_SWAP_DEBOUNCE_MS);
    } else {
      pendingHotSwapAfterStart = false;
    }
  }

  return {
    attachTrackEndedHotSwap,
    ensureDeviceChangeListener,
    removeDeviceChangeListener,
    clearActiveTrackEndedListener,
    reset,
    clearTimerRef,
    flushPendingAfterStart,
  };
}
