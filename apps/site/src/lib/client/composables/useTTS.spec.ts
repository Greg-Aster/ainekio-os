import assert from 'node:assert/strict';
import {
  createTTSPlaybackRequestTracker,
  normalizeTextForSpeech,
  resumeAudioContextWithTimeout,
  useTTS,
} from './useTTS.js';

assert.equal(
  normalizeTextForSpeech('First paragraph.\n\nSecond   paragraph.'),
  'First paragraph.\n\nSecond paragraph.',
  'speech normalization must preserve paragraph boundaries for chunking',
);

assert.equal(
  normalizeTextForSpeech('Inspect inspect_frame and target_point at 3.5m 😊🤖!'),
  'Inspect inspect frame and target point at 3.5m!',
  'speech normalization must strip emojis and separate snake_case tokens without collapsing underscores or removing digits',
);

assert.equal(
  normalizeTextForSpeech('🤖 👍🏽 🇺🇸 1️⃣'),
  '',
  'emoji-only strings must normalize to empty so no synthesis request fires',
);

const blockedAudioContext = {
  state: 'suspended' as AudioContextState,
  resume: () => new Promise<void>(() => {}),
};
assert.equal(
  await resumeAudioContextWithTimeout(blockedAudioContext, 5),
  false,
  'a browser autoplay block must settle instead of holding a delivery lease forever',
);

const resumableAudioContext = {
  state: 'suspended' as AudioContextState,
  async resume() {
    this.state = 'running';
  },
};
assert.equal(
  await resumeAudioContextWithTimeout(resumableAudioContext, 5),
  true,
  'a browser audio context that resumes must admit queue playback',
);

const playbackRequests = createTTSPlaybackRequestTracker();
const queuedPlayback = playbackRequests.begin('tts-queued-delivery');

assert.equal(
  playbackRequests.owns('tts-queued-delivery'),
  true,
  'the active queue delivery must own its correlated shared playback request',
);

const manualPlayback = playbackRequests.begin();
assert.equal(
  playbackRequests.interrupt('tts-queued-delivery'),
  false,
  'a stale queue interruption must not target newer explicit manual playback',
);
assert.equal(
  playbackRequests.isActive(manualPlayback),
  true,
  'rejecting a stale queue interruption must preserve manual playback ownership',
);

playbackRequests.finish(queuedPlayback);
assert.equal(
  playbackRequests.isActive(manualPlayback),
  true,
  'completion from superseded queue playback must not clear newer manual ownership',
);

const nextQueuedPlayback = playbackRequests.begin('tts-next-delivery');
assert.equal(
  playbackRequests.interrupt('tts-next-delivery'),
  true,
  'a correlated queue interruption must retain authority over its own playback',
);
assert.equal(
  playbackRequests.isActive(nextQueuedPlayback),
  false,
  'correlated interruption must release queue playback ownership',
);

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
let streamRequestCount = 0;
let scheduledStreamSources = 0;
let queuedStreamStartedResolve: (() => void) | undefined;
let manualStreamStartedResolve: (() => void) | undefined;
let manualStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
const queuedStreamStarted = new Promise<void>((resolve) => {
  queuedStreamStartedResolve = resolve;
});
const manualStreamStarted = new Promise<void>((resolve) => {
  manualStreamStartedResolve = resolve;
});

globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/api/voice-settings')) {
    return Response.json({ provider: 'kokoro' });
  }
  if (url.endsWith('/api/tts-stream')) {
    streamRequestCount += 1;
    if (streamRequestCount === 1) {
      queuedStreamStartedResolve?.();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        }, { once: true });
      });
    }

    const body = streamRequestCount === 2
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            manualStreamController = controller;
            manualStreamStartedResolve?.();
          },
        })
      : new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'data: {"chunk_index":0,"total_sentences":1,"audio_base64":"AQ==","is_final":true}\n\n',
            ));
            controller.enqueue(new TextEncoder().encode(
              'data: {"event":"complete","total_chunks":1}\n\n',
            ));
            controller.close();
          },
        });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
  return Response.json({});
};

class FakeAudioBufferSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  connect() {}
  start() {
    scheduledStreamSources += 1;
    queueMicrotask(() => this.onended?.());
  }
  stop() {}
}

class FakeAudioContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  async resume() {}
  async close() {}
  async decodeAudioData() {
    return { duration: 0.1 };
  }
  createBufferSource() {
    return new FakeAudioBufferSource();
  }
  createBuffer() {
    return {};
  }
}

try {
  const ttsApi = useTTS();
  const queuedResult = ttsApi.speak('Queued automatic speech.', {
    streaming: true,
    requestId: 'tts-runtime-delivery',
  });
  await queuedStreamStarted;
  ttsApi.interruptPlayback('interrupted');
  assert.equal(await queuedResult, 'interrupted');

  const manualResult = ttsApi.speak('Explicit message replay.', { streaming: true });
  await manualStreamStarted;
  assert.equal(
    ttsApi.interruptPlaybackRequest('tts-runtime-delivery', 'interrupted'),
    false,
    'the late queue interruption must be rejected after manual replay owns the channel',
  );
  manualStreamController?.enqueue(new TextEncoder().encode(
    'data: {"event":"complete","total_chunks":0}\n\n',
  ));
  manualStreamController?.close();
  assert.equal(
    await manualResult,
    'completed',
    'manual replay must survive the stale queue interruption and complete',
  );

  const windowEvents = new EventTarget();
  globalThis.window = Object.assign(windowEvents, {
    AudioContext: FakeAudioContext,
  }) as unknown as Window & typeof globalThis;
  assert.equal(
    await ttsApi.speak('First phrase should start immediately.', { streaming: true }),
    'completed',
  );
  assert.equal(
    scheduledStreamSources,
    1,
    'the first decoded phrase must be scheduled without waiting for a second chunk',
  );

  // Verify voice-settings-updated invalidates voiceProviderCache without ChatInterface mounted.
  let currentProvider = 'kokoro';
  let batchHits = 0;
  let streamHits = 0;
  let settingsFetches = 0;
  const reportedPlaybackStates: Array<{ action: string; active: boolean; requestId?: string; timestamp: string }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/tts-queue-delivery')) {
      const payload = JSON.parse(String(init?.body ?? '{}'));
      if (payload.action === 'playback_state') {
        reportedPlaybackStates.push(payload);
      }
      return Response.json({ accepted: true });
    }
    if (url.endsWith('/api/voice-settings')) {
      settingsFetches += 1;
      return Response.json({ provider: currentProvider });
    }
    if (url.endsWith('/api/voice-models')) {
      return Response.json({ multiVoice: false, models: ['en_US-amy-medium'] });
    }
    if (url.endsWith('/api/tts')) {
      batchHits += 1;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    if (url.endsWith('/api/tts-stream')) {
      streamHits += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"event":"complete","total_chunks":0}\n\n',
          ));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json({});
  };
  ttsApi.refreshVoiceSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await ttsApi.speak('Stream while Kokoro is active.'), 'completed');
  assert.equal(streamHits, 1);
  assert.equal(batchHits, 0);

  // Switch provider and notify via voice-settings-updated (no ChatInterface mounted).
  currentProvider = 'piper';
  windowEvents.dispatchEvent(new CustomEvent('voice-settings-updated'));
  const fetchesBefore = settingsFetches;
  assert.equal(await ttsApi.speak('Batch after provider switched to Piper.'), 'completed');
  assert.ok(settingsFetches > fetchesBefore, 'voice-settings-updated must invalidate cached voice provider');
  assert.equal(batchHits, 1, 'next speak() must route to Piper batch endpoint');
  assert.deepEqual(
    reportedPlaybackStates.map(entry => entry.active),
    [true, false],
    'batch Web Audio playback must report active=true on start and active=false on completion to /api/tts-queue-delivery',
  );

  reportedPlaybackStates.length = 0;
  currentProvider = 'kokoro';
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/tts-queue-delivery')) {
      const payload = JSON.parse(String(init?.body ?? '{}'));
      if (payload.action === 'playback_state') reportedPlaybackStates.push(payload);
      return Response.json({ accepted: true });
    }
    if (url.endsWith('/api/voice-settings')) return Response.json({ provider: 'kokoro' });
    if (url.endsWith('/api/tts-stream')) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"chunk_index":0,"total_sentences":1,"audio_base64":"AQ==","is_final":true}\n\n',
          ));
          controller.enqueue(new TextEncoder().encode(
            'data: {"event":"complete","total_chunks":1}\n\n',
          ));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json({});
  };
  ttsApi.refreshVoiceSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    await ttsApi.speak('Streamed Kokoro speech reports playback transitions.', {
      streaming: true,
      requestId: 'tts-beat-corr-1',
    }),
    'completed',
  );
  assert.deepEqual(
    reportedPlaybackStates.map(entry => ({ active: entry.active, requestId: entry.requestId })),
    [
      { active: true, requestId: 'tts-beat-corr-1' },
      { active: false, requestId: 'tts-beat-corr-1' },
    ],
    'streaming Web Audio playback must report active=true on first scheduled chunk and active=false on completion with correlated requestId',
  );

  // Verify speakText settles via resumeAudioContextWithTimeout when AudioContext stays suspended.
  ttsApi.cleanup();
  class HungSuspendedAudioContext extends FakeAudioContext {
    state = 'suspended';
    override resume() {
      return new Promise<void>(() => {});
    }
  }
  globalThis.window = Object.assign(new EventTarget(), {
    AudioContext: HungSuspendedAudioContext,
  }) as unknown as Window & typeof globalThis;
  assert.equal(
    await ttsApi.speak('Should settle instead of hanging on suspended AudioContext.', { provider: 'piper', streaming: false }),
    'failed',
  );
} finally {
  useTTS().cleanup();
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete (globalThis as { window?: Window }).window;
  else globalThis.window = originalWindow;
}

console.log('useTTS.spec.ts passed');
