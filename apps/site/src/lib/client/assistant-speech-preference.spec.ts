import assert from 'node:assert/strict';
import { get, writable } from 'svelte/store';
import {
  assistantSpeechEnabledFromPrefs,
  readAssistantSpeechEnabled,
  nextSpeechOutputState,
  speechOutputState,
  speechOutputSettings,
  createClientId,
  assistantSpeechPreference,
  applyAssistantSpeechPreference,
  resetAssistantSpeechPreference,
  resolveEffectiveSpeechProvider,
  syncAssistantSpeechPreference,
  connectAssistantSpeechPreferenceSync,
} from './assistant-speech-preference.js';
import type { CurrentUser } from '../../stores/navigation.js';

const storage = (value: string | null) => ({
  getItem: () => value,
});

assert.equal(assistantSpeechEnabledFromPrefs(undefined), true);
assert.equal(assistantSpeechEnabledFromPrefs({}), true);
assert.equal(assistantSpeechEnabledFromPrefs({ speechDisabled: false }), true);
assert.equal(assistantSpeechEnabledFromPrefs({ speechDisabled: true }), false);
assert.equal(assistantSpeechEnabledFromPrefs({ ttsEnabled: false }), true);

assert.equal(readAssistantSpeechEnabled(storage(null)), true);
assert.equal(readAssistantSpeechEnabled(storage('{broken')), true);
assert.equal(readAssistantSpeechEnabled(storage('{"speechDisabled":false}')), true);
assert.equal(readAssistantSpeechEnabled(storage('{"speechDisabled":true}')), false);

for (const state of ['off', 'browser', 'body-control'] as const) {
  assert.equal(speechOutputState(speechOutputSettings(state)), state);
}
assert.equal(speechOutputState({ outputTarget: 'robot', speechDisabled: true }), 'off');
assert.equal(speechOutputState({ outputTarget: 'robot', speechDisabled: false }), 'body-control');
assert.equal(speechOutputState({ tts: { outputTarget: 'robot', speechDisabled: false } }), 'body-control');
assert.equal(speechOutputState({ tts: { outputTarget: 'local', speechDisabled: true } }), 'off');
assert.equal(nextSpeechOutputState('off'), 'browser');
assert.equal(nextSpeechOutputState('browser'), 'body-control');
assert.equal(nextSpeechOutputState('body-control'), 'off');
assert.deepEqual(speechOutputSettings('off'), { speechDisabled: true }, 'turning off retains the saved destination');

// LAN-safe createClientId() must work both with crypto.randomUUID and with getRandomValues fallback.
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
assert.match(createClientId(), uuidPattern);
const originalCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
try {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: {
      getRandomValues(arr: Uint8Array) {
        for (let i = 0; i < arr.length; i++) arr[i] = (i * 17 + 3) & 0xff;
        return arr;
      },
    },
  });
  const fallbackId = createClientId();
  assert.match(fallbackId, uuidPattern, 'non-HTTPS LAN fallback must still generate a valid v4 UUID');
} finally {
  if (originalCryptoDesc) Object.defineProperty(globalThis, 'crypto', originalCryptoDesc);
}

// Shared reactive speech preference store stays isolated across profile/auth switches
// and does not leak a prior user's speechDisabled state to a newly logged-in user.
{
  resetAssistantSpeechPreference(null);
  const userStore = writable<CurrentUser | null>(null);
  const targetWindow = new EventTarget();
  const responses: Record<string, { speechDisabled: boolean; outputTarget: 'local' | 'robot'; provider: 'piper' | 'kokoro' }> = {
    alice: { speechDisabled: true, outputTarget: 'local', provider: 'piper' },
    bob: { speechDisabled: false, outputTarget: 'local', provider: 'kokoro' },
  };
  let activeUsername = '';
  const pendingFetches: Array<{ username: string; signal?: AbortSignal; resolve: (r: Response) => void }> = [];

  const disconnect = connectAssistantSpeechPreferenceSync({
    userStore,
    windowTarget: targetWindow,
    fetcher: (_path, init) => {
      const username = activeUsername;
      return new Promise<Response>((resolve) => {
        pendingFetches.push({ username, signal: init?.signal ?? undefined, resolve });
      });
    },
  });

  try {
    activeUsername = 'alice';
    userStore.set({ id: 'u1', username: 'alice', role: 'owner' });
    assert.equal(pendingFetches.length, 1);
    pendingFetches[0]!.resolve(Response.json(responses.alice));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get(assistantSpeechPreference).speechDisabled, true);
    assert.equal(readAssistantSpeechEnabled(), false, 'Alice with speechDisabled=true must suppress browser playback');

    // Switch to Bob: state resets immediately and fetches Bob's server settings without reading Alice's prefs.
    activeUsername = 'bob';
    userStore.set({ id: 'u2', username: 'bob', role: 'standard' });
    assert.equal(get(assistantSpeechPreference).loaded, false);
    assert.equal(readAssistantSpeechEnabled(), true, 'newly logged-in Bob must not inherit Alice speechDisabled=true');
    assert.equal(pendingFetches.length, 2);

    // Trigger an older fetch and then apply a newer local update; older fetch must be aborted/ignored.
    const olderSync = syncAssistantSpeechPreference({
      userKey: get(assistantSpeechPreference).userKey,
      fetcher: (_path, init) => new Promise<Response>((resolve) => {
        pendingFetches.push({ username: 'stale-bob', signal: init?.signal ?? undefined, resolve });
      }),
    });
    assert.equal(pendingFetches[1]!.signal?.aborted, true, 'superseding sync aborts earlier GET');
    applyAssistantSpeechPreference({ speechDisabled: false, outputTarget: 'robot' });
    assert.equal(pendingFetches[2]!.signal?.aborted, true, 'local write aborts older in-flight GET');
    assert.equal(get(assistantSpeechPreference).speechOutput, 'body-control');
    assert.equal(readAssistantSpeechEnabled(), false, 'body-control routing suppresses local browser playback');
    pendingFetches[2]!.resolve(Response.json({ speechDisabled: true, outputTarget: 'local' }));
    await olderSync;
    assert.equal(get(assistantSpeechPreference).speechOutput, 'body-control', 'stale GET cannot overwrite newer toggle');

    // voice-settings-updated event with detail updates shared store synchronously, including kiolec + innerProvider.
    targetWindow.dispatchEvent(new CustomEvent('voice-settings-updated', {
      detail: { speechDisabled: false, outputTarget: 'local', provider: 'kokoro', innerProvider: 'kiolec' },
    }));
    assert.equal(get(assistantSpeechPreference).speechOutput, 'browser');
    assert.equal(get(assistantSpeechPreference).provider, 'kokoro');
    assert.equal(get(assistantSpeechPreference).innerProvider, 'kiolec');
    assert.equal(resolveEffectiveSpeechProvider(get(assistantSpeechPreference), 'conversation'), 'kokoro');
    assert.equal(resolveEffectiveSpeechProvider(get(assistantSpeechPreference), 'inner'), 'kiolec');
    assert.equal(readAssistantSpeechEnabled(), true);

    targetWindow.dispatchEvent(new CustomEvent('voice-settings-updated', {
      detail: { provider: 'kiolec', innerProvider: 'same' },
    }));
    assert.equal(get(assistantSpeechPreference).provider, 'kiolec');
    assert.equal(get(assistantSpeechPreference).innerProvider, 'same');
    assert.equal(resolveEffectiveSpeechProvider(get(assistantSpeechPreference), 'inner'), 'kiolec');

    // Turning off retains saved destination in store.
    applyAssistantSpeechPreference({ speechDisabled: true });
    assert.equal(get(assistantSpeechPreference).speechOutput, 'off');
    assert.equal(get(assistantSpeechPreference).outputTarget, 'local');

    // Auth failure resets state cleanly.
    targetWindow.dispatchEvent(new CustomEvent('mh:api-auth-failure'));
    assert.equal(get(assistantSpeechPreference).loaded, false);
    assert.equal(get(assistantSpeechPreference).userKey, null);
  } finally {
    disconnect();
    resetAssistantSpeechPreference(null);
  }
}

console.log('assistant-speech-preference.spec.ts passed');
