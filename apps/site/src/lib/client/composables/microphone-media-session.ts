/**
 * Hardware Bluetooth / Headset MediaSession Controller
 */

import { get, type Writable } from 'svelte/store';

export interface MediaSessionControllerDeps {
  isCleanedUp: () => boolean;
  isConversationMode: Writable<boolean>;
  isRecording: Writable<boolean>;
  toggleConversationMode: () => void;
  stopMic: () => void;
}

export function createMediaSessionController(deps: MediaSessionControllerDeps) {
  let mediaSessionEnabled = false;
  let mediaSessionSilentAudio: HTMLAudioElement | null = null;

  function setupMediaSession(): void {
    if (deps.isCleanedUp() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return;
    }
    if (mediaSessionEnabled) return;

    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
      } catch {}
      mediaSessionSilentAudio = null;
    }

    const silentAudio = new Audio();
    silentAudio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
    silentAudio.loop = true;
    silentAudio.volume = 0.001;
    mediaSessionSilentAudio = silentAudio;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Ainekio OS Voice Input',
      artist: 'Ready to listen',
      album: 'Voice Assistant',
    });

    navigator.mediaSession.setActionHandler('play', () => {
      mediaSessionSilentAudio?.play().catch(() => {});
      if (!get(deps.isConversationMode)) {
        deps.toggleConversationMode();
      }
      navigator.mediaSession.playbackState = 'playing';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Ainekio OS Voice Input',
        artist: 'Live conversation active',
        album: 'Voice Assistant',
      });
    });

    navigator.mediaSession.setActionHandler('pause', () => {
      if (get(deps.isConversationMode)) {
        deps.toggleConversationMode();
        navigator.mediaSession.playbackState = 'paused';
      } else {
        deps.toggleConversationMode();
        navigator.mediaSession.playbackState = 'playing';
      }
    });

    navigator.mediaSession.setActionHandler('stop', () => {
      if (get(deps.isConversationMode)) {
        deps.toggleConversationMode();
      } else if (get(deps.isRecording)) {
        deps.stopMic();
      }
      mediaSessionSilentAudio?.pause();
      navigator.mediaSession.playbackState = 'none';
    });

    silentAudio
      .play()
      .then(() => {
        if (deps.isCleanedUp() || mediaSessionSilentAudio !== silentAudio) {
          try {
            silentAudio.pause();
            silentAudio.removeAttribute?.('src');
            silentAudio.src = '';
          } catch {}
          return;
        }
        mediaSessionEnabled = true;
        navigator.mediaSession.playbackState = 'paused';
      })
      .catch(() => {});
  }

  function disableMediaSession(): void {
    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
        mediaSessionSilentAudio.load?.();
      } catch {}
      mediaSessionSilentAudio = null;
    }

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('stop', null);
        navigator.mediaSession.metadata = null;
      } catch {}
    }

    mediaSessionEnabled = false;
  }

  return { setupMediaSession, disableMediaSession };
}
