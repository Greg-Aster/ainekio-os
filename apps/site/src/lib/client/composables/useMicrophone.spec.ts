import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { calculateVoiceVolume } from '../utils/audio-utils.js';

// Verify calculateVoiceVolume excludes DC bin 0 and honors analyser.context.sampleRate.
{
  const dcOnlyAnalyser = {
    fftSize: 256,
    frequencyBinCount: 128,
    context: { sampleRate: 48000 },
    getByteFrequencyData(data: Uint8Array) {
      data.fill(0);
      data[0] = 255; // DC bin 0 only
    },
  } as unknown as AnalyserNode;
  assert.equal(calculateVoiceVolume(dcOnlyAnalyser, 150), 0, 'DC bin 0 must never be averaged into voice volume');

  // At 16kHz with fftSize=256, binSize=62.5Hz -> voice bins are [1..48] (up to 3000Hz).
  // Put energy only at bin 40 (~2500Hz at 16kHz, but ~7500Hz > 3000Hz at 48kHz!).
  const bin40Only = (sampleRate: number) => ({
    fftSize: 256,
    frequencyBinCount: 128,
    context: { sampleRate },
    getByteFrequencyData(data: Uint8Array) {
      data.fill(0);
      data[40] = 255;
    },
  } as unknown as AnalyserNode);
  assert.ok(calculateVoiceVolume(bin40Only(16000), 150) > 0, '16kHz sampleRate must include 2500Hz bin 40 in voice range');
  assert.equal(calculateVoiceVolume(bin40Only(48000), 150), 0, '48kHz sampleRate must exclude 7500Hz bin 40 from voice range');
}

// Actual microphone lifecycle, controlled browser event delivery and transport.
// No microphone, audio playback, transcription service or model is invoked.
let now = 1_000;
let volume = 255;
let playing = false;
let nextRafId = 0;
const animationFrames = new Map<number, FrameRequestCallback>();
const cancelledFrames: number[] = [];
const stoppedRecorders: Recorder[] = [];
const requests: { url: URL; bytes: Uint8Array; signal?: AbortSignal | null }[] = [];
const recorders: Recorder[] = [];
let tracksStopped = 0;
let contextsClosed = 0;
let throwOnMediaRecorder = false;
let getUserMediaCalls = 0;
let getUserMediaOverride: (() => Promise<any>) | null = null;
let fetchOverride: ((url: string, options?: RequestInit) => Promise<Response>) | null = null;
const originalGlobals = new Map([
  'window', 'document', 'navigator', 'MediaRecorder', 'AudioContext',
  'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'Audio', 'MediaMetadata',
].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalNow = Date.now;
class Recorder {
  static isTypeSupported() { return true; }
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  data = new Uint8Array([1, 2, 3]);
  constructor(_stream: unknown, _options: unknown) {
    if (throwOnMediaRecorder) throw new Error('Simulated MediaRecorder failure');
    recorders.push(this);
  }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; stoppedRecorders.push(this); }
  finish() {
    this.ondataavailable?.({ data: new Blob([this.data]) });
    this.onstop?.();
  }
}
class Context {
  sampleRate = 48000;
  createMediaStreamSource() { return { connect() {} }; }
  createAnalyser() {
    return {
      fftSize: 256,
      frequencyBinCount: 128,
      context: this,
      getByteFrequencyData(data: Uint8Array) { data.fill(volume); },
    };
  }
  async close() { contextsClosed += 1; }
}
function setGlobal(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
async function settle(condition: () => boolean) {
  for (let turn = 0; turn < 50; turn++) {
    if (condition()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail('Expected browser lifecycle handoff did not arrive');
}
function tick() {
  const entries = [...animationFrames.entries()];
  animationFrames.clear();
  for (const [, callback] of entries) callback(now);
}
const defaultWindow = Object.assign(new EventTarget(), {
  isSecureContext: true,
  location: { origin: 'http://127.0.0.1:4322' },
  setTimeout,
  clearTimeout,
});
setGlobal('window', defaultWindow);
setGlobal('document', new EventTarget());
setGlobal('navigator', {
  mediaDevices: {
    async getUserMedia() {
      getUserMediaCalls += 1;
      if (getUserMediaOverride) return getUserMediaOverride();
      return { getTracks: () => [{ stop() { tracksStopped += 1; } }] };
    },
  },
});
setGlobal('MediaRecorder', Recorder);
setGlobal('AudioContext', Context);
setGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
  const id = ++nextRafId;
  animationFrames.set(id, callback);
  return id;
});
setGlobal('cancelAnimationFrame', (id: number) => {
  cancelledFrames.push(id);
  animationFrames.delete(id);
});
setGlobal('fetch', async (url: string, options?: RequestInit) => {
  if (fetchOverride) return fetchOverride(url, options);
  if (url === '/api/activity-ping') return Response.json({});
  const target = new URL(url, 'http://fixture.invalid');
  assert.equal(target.pathname, '/api/stt');
  assert.equal(target.searchParams.has('collect'), false);
  requests.push({ url: target, bytes: new Uint8Array(options!.body as ArrayBuffer), signal: options?.signal });
  return Response.json({ transcript: '' });
});
Date.now = () => now;
const { useMicrophone } = await import('./useMicrophone.js');
const mic = useMicrophone({ getTTSPlaying: () => playing, onTranscript() {}, onSystemMessage() {}, isComponentMounted: () => true });

try {
  // Dead browser-native SpeechRecognition exports must be removed.
  for (const deadKey of ['setSTTBackend', 'getSTTBackend', 'isNativeSpeechAvailable', 'queuedMessage', 'whisperStatus']) {
    assert.equal(deadKey in mic, false, `dead export ${deadKey} must be removed`);
  }

  // RFT020: stop changes state synchronously; final data and stop arrive later.
  mic.toggleContinuousMode();
  await settle(() => recorders.length === 1);
  tick();
  assert.equal(get(mic.isRecording), true);
  assert.equal(animationFrames.size, 1, 'exactly one VAD rAF loop runs');
  const continuous = recorders.at(-1)!;
  now += 13_634;
  mic.toggleContinuousMode();
  assert.equal(get(mic.isContinuousMode), false);
  assert.equal(get(mic.isRecording), false);
  assert.ok(stoppedRecorders.includes(continuous));
  continuous.finish();
  await settle(() => requests.length === 1);
  assert.deepEqual(requests[0]!.bytes, continuous.data);
  await settle(() => !get(mic.isRecording));

  // Existing single-stop case keeps the final audio bytes.
  await mic.startMic();
  const single = recorders.at(-1)!;
  now += 2_000;
  mic.stopMic();
  single.finish();
  await settle(() => requests.length === 2);
  assert.deepEqual(requests[1]!.bytes, single.data);

  // TTS-driven stop still finalizes the original recording.
  await mic.startMic();
  const tts = recorders.at(-1)!;
  now += 1_500;
  playing = true;
  tick();
  assert.equal(tts.state, 'inactive');
  playing = false;
  tts.finish();
  await settle(() => requests.length === 3);

  // The existing short/empty checks remain; no clamp or lowered threshold.
  await mic.startMic();
  const short = recorders.at(-1)!;
  now += 100;
  mic.stopMic();
  short.finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  await mic.startMic();
  const empty = recorders.at(-1)!;
  empty.data = new Uint8Array();
  now += 1_500;
  mic.stopMic();
  empty.finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);

  // A late finalizer cannot clear a newer recorder's timing, chunks or UI state.
  mic.toggleContinuousMode();
  const beforeContinuous = recorders.length;
  await settle(() => recorders.length > beforeContinuous);
  tick();
  const older = recorders.at(-1)!;
  now += 1_500;
  mic.toggleContinuousMode();
  await mic.startMic();
  const newer = recorders.at(-1)!;
  newer.data = new Uint8Array([8, 9]);
  older.finish();
  await settle(() => requests.length === 4);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(get(mic.isRecording), true, 'old finalization leaves the newer recorder active');
  now += 2_000;
  mic.stopMic();
  newer.finish();
  await settle(() => requests.length === 5);
  assert.deepEqual(requests[3]!.bytes, older.data);
  assert.deepEqual(requests[4]!.bytes, newer.data);

  // Continuous mode must never compound rAF loops across multiple utterances.
  mic.toggleContinuousMode();
  const beforeMulti = recorders.length;
  await settle(() => recorders.length > beforeMulti);
  for (let round = 0; round < 3; round++) {
    volume = 255;
    tick();
    const rec = recorders.at(-1)!;
    assert.equal(animationFrames.size, 1, `round ${round}: must have exactly 1 active VAD rAF loop`);
    now += 1_500;
    mic.stopMic();
    const beforeReq = requests.length;
    rec.finish();
    await settle(() => requests.length === beforeReq + 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(animationFrames.size, 1, `round ${round}: finalizeMic restart must not compound rAF loops`);
  }
  mic.toggleContinuousMode();
  assert.equal(animationFrames.size, 0, 'stopping continuous mode cancels the VAD rAF loop');

  // Explicit TTS suspension still discards an interrupted continuous capture.
  mic.toggleContinuousMode();
  const beforeSuspension = recorders.length;
  await settle(() => recorders.length > beforeSuspension);
  tick();
  const suspended = recorders.at(-1)!;
  now += 1_500;
  mic.suspendContinuousForTTS();
  suspended.finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 8);
  mic.toggleContinuousMode();

  // Guard concurrent startMic calls and release stream + AudioContext if MediaRecorder throws.
  let resolveMicPermission!: (stream: any) => void;
  const beforeGumCalls = getUserMediaCalls;
  getUserMediaOverride = () => new Promise(resolve => { resolveMicPermission = resolve; });
  const startA = mic.startMic();
  const startB = mic.startMic();
  assert.equal(getUserMediaCalls, beforeGumCalls + 1, 'concurrent startMic must not call getUserMedia twice');
  const tracksBefore = tracksStopped;
  const ctxBefore = contextsClosed;
  throwOnMediaRecorder = true;
  resolveMicPermission({ getTracks: () => [{ stop() { tracksStopped += 1; } }] });
  await Promise.all([startA, startB]);
  throwOnMediaRecorder = false;
  getUserMediaOverride = null;
  assert.equal(tracksStopped, tracksBefore + 1, 'stream tracks must be stopped when MediaRecorder constructor throws');
  assert.equal(contextsClosed, ctxBefore + 1, 'AudioContext must be closed when MediaRecorder constructor throws');

  // Late getUserMedia resolution after cleanup must immediately release tracks without leaking.
  let resolveLateStream!: (stream: any) => void;
  let mounted2 = true;
  const transcripts2: string[] = [];
  const messages2: string[] = [];
  const mic2 = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript: (t) => transcripts2.push(t),
    onSystemMessage: (m) => messages2.push(m),
    isComponentMounted: () => mounted2,
  });
  getUserMediaOverride = () => new Promise(resolve => { resolveLateStream = resolve; });
  const pendingStart = mic2.startMic();
  const tracksBeforeLate = tracksStopped;
  const ctxBeforeLate = contextsClosed;
  mounted2 = false;
  mic2.cleanup();
  resolveLateStream({ getTracks: () => [{ stop() { tracksStopped += 1; } }] });
  await pendingStart;
  getUserMediaOverride = null;
  assert.equal(tracksStopped, tracksBeforeLate + 1, 'late getUserMedia after cleanup must release its tracks');
  assert.equal(contextsClosed, ctxBeforeLate, 'late getUserMedia after cleanup must not open an AudioContext');

  // cleanup() must null recorder.onstop before stopping tracks (no post-unmount /api/stt upload)
  // AND abort any in-flight /api/stt fetch without invoking callbacks after unmount.
  let mounted3 = true;
  const transcripts3: string[] = [];
  const messages3: string[] = [];
  const mic3 = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript: (t) => transcripts3.push(t),
    onSystemMessage: (m) => messages3.push(m),
    isComponentMounted: () => mounted3,
  });
  await mic3.startMic();
  const activeOnUnmount = recorders.at(-1)!;
  now += 2_000;
  const reqBeforeUnmount = requests.length;
  mounted3 = false;
  mic3.cleanup();
  activeOnUnmount.finish(); // simulates browser firing onstop asynchronously after stop()
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, reqBeforeUnmount, 'cleanup must prevent post-unmount /api/stt uploads');
  assert.equal(transcripts3.length, 0);

  // In-flight STT fetch must be aborted on cleanup().
  let mounted4 = true;
  let sttSignal: AbortSignal | undefined;
  const transcripts4: string[] = [];
  const messages4: string[] = [];
  const mic4 = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript: (t) => transcripts4.push(t),
    onSystemMessage: (m) => messages4.push(m),
    isComponentMounted: () => mounted4,
  });
  await mic4.startMic();
  const rec4 = recorders.at(-1)!;
  now += 2_000;
  fetchOverride = (url, opts) => {
    if (url === '/api/activity-ping') return Promise.resolve(Response.json({}));
    sttSignal = opts?.signal ?? undefined;
    return new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  };
  mic4.stopMic();
  rec4.finish();
  await settle(() => Boolean(sttSignal));
  mounted4 = false;
  mic4.cleanup();
  fetchOverride = null;
  assert.equal(sttSignal?.aborted, true, 'cleanup must abort in-flight /api/stt fetch');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(transcripts4.length, 0);

  // Media Session silentAudio must be paused and released in disableMediaSession() and cleanup().
  const createdAudios: FakeAudio[] = [];
  class FakeAudio {
    src = '';
    loop = false;
    volume = 1;
    paused = true;
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    load() {}
    constructor() { createdAudios.push(this); }
  }
  class FakeMediaMetadata {
    constructor(public init: any) {}
  }
  const handlers: Record<string, unknown> = {};
  setGlobal('Audio', FakeAudio);
  setGlobal('MediaMetadata', FakeMediaMetadata);
  (globalThis.navigator as any).mediaSession = {
    metadata: null,
    playbackState: 'none',
    setActionHandler(name: string, fn: unknown) { handlers[name] = fn; },
  };
  const micMedia = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript() {},
    onSystemMessage() {},
    isComponentMounted: () => true,
  });
  micMedia.setupMediaSession();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(createdAudios.length, 1);
  assert.equal(createdAudios[0]!.paused, false);
  assert.ok(createdAudios[0]!.src.length > 0);
  micMedia.disableMediaSession();
  assert.equal(createdAudios[0]!.paused, true, 'disableMediaSession must pause silentAudio');
  assert.equal(createdAudios[0]!.src, '', 'disableMediaSession must clear silentAudio src');
  assert.equal(handlers.play, null);
  micMedia.cleanup();

  // Mobile WebView bridge: origin/source validation, conversation restart -> startMobileSpeech(), and cleanup timer cancellation.
  const postedToRN: any[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let timerSeq = 0;
  const scheduledTimers = new Map<number, { fn: () => void; delay: number }>();
  setGlobal('setTimeout', ((fn: () => void, delay = 0) => {
    const id = ++timerSeq;
    scheduledTimers.set(id, { fn, delay });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  setGlobal('clearTimeout', ((id: ReturnType<typeof setTimeout>) => {
    scheduledTimers.delete(id as unknown as number);
  }) as typeof clearTimeout);

  try {
    const mobileWindow = Object.assign(new EventTarget(), {
      isSecureContext: true,
      location: { origin: 'http://127.0.0.1:4322' },
      ReactNativeWebView: {
        postMessage(msg: string) { postedToRN.push(JSON.parse(msg)); },
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    const mobileDocument = new EventTarget();
    setGlobal('window', mobileWindow);
    setGlobal('document', mobileDocument);
    const mobileTranscripts: string[] = [];
    const mobileMic = useMicrophone({
      getTTSPlaying: () => false,
      onTranscript: (t) => mobileTranscripts.push(t),
      onSystemMessage() {},
      isComponentMounted: () => true,
    });
    assert.equal(mobileMic.isMobileDevice(), true);
    mobileMic.toggleConversationMode();
    assert.deepEqual(postedToRN, [{ type: 'speech-start' }]);

    // Untrusted cross-origin message must be ignored.
    const evilEvent = Object.assign(new Event('message'), {
      origin: 'https://evil.example',
      source: {} as Window,
      data: JSON.stringify({ type: 'speech-result', transcript: 'injected', isFinal: true }),
    });
    mobileWindow.dispatchEvent(evilEvent);
    assert.deepEqual(mobileTranscripts, [], 'untrusted origin messages must be rejected');

    // Trusted WebView message (empty origin, null source) delivers transcript and restarts via startMobileSpeech().
    const gumBeforeMobile = getUserMediaCalls;
    const trustedEvent = Object.assign(new Event('message'), {
      origin: '',
      source: null,
      data: JSON.stringify({ type: 'speech-result', transcript: 'hello mobile', isFinal: true }),
    });
    mobileWindow.dispatchEvent(trustedEvent);
    assert.deepEqual(mobileTranscripts, ['hello mobile']);

    // Drive conversation restart timers through PROCESSING -> COOLDOWN -> startMobileSpeech()
    const runNextRestartTimer = () => {
      const entry = [...scheduledTimers.entries()].find(([, t]) => t.delay <= 2000);
      assert.ok(entry, 'expected conversation restart timer');
      scheduledTimers.delete(entry[0]);
      now += entry[1].delay;
      entry[1].fn();
    };
    now += 1_000;
    runNextRestartTimer(); // PROCESSING -> COOLDOWN
    runNextRestartTimer(); // COOLDOWN -> READY -> LISTENING -> startMobileSpeech()
    assert.equal(
      postedToRN.filter(m => m.type === 'speech-start').length,
      2,
      'mobile conversation restart must invoke startMobileSpeech() via ReactNativeWebView bridge',
    );
    assert.equal(getUserMediaCalls, gumBeforeMobile, 'mobile conversation restart must not invoke desktop VAD getUserMedia');

    // cleanup() must cancel ALL tracked timers (including the 30s conversation timeout).
    assert.ok(scheduledTimers.size > 0);
    mobileMic.cleanup();
    assert.equal(scheduledTimers.size, 0, 'cleanup() must clear every tracked setTimeout timer');
  } finally {
    setGlobal('setTimeout', originalSetTimeout);
    setGlobal('clearTimeout', originalClearTimeout);
  }

  console.log('useMicrophone.spec.ts: audio-utils, rAF isolation, concurrency, cleanup, MediaSession and mobile bridge passed');
} finally {
  mic.cleanup();
  Date.now = originalNow;
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
}
