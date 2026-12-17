import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import type { FrameProcessorOptions, RealTimeVADOptions } from '@ricky0123/vad-web';
import { calculateVoiceVolume } from '../utils/audio-utils.js';

// 1. Verify calculateVoiceVolume (used by VoiceSettings test meter) excludes DC bin 0 and honors sampleRate.
{
  const dcOnlyAnalyser = {
    fftSize: 256,
    frequencyBinCount: 128,
    context: { sampleRate: 48000 },
    getByteFrequencyData(data: Uint8Array) {
      data.fill(0);
      data[0] = 255;
    },
  } as unknown as AnalyserNode;
  assert.equal(calculateVoiceVolume(dcOnlyAnalyser, 150), 0, 'DC bin 0 must never be averaged into voice volume');

  const bin40Only = (sampleRate: number) => ({
    fftSize: 256,
    frequencyBinCount: 128,
    context: { sampleRate },
    getByteFrequencyData(data: Uint8Array) {
      data.fill(0);
      data[40] = 255;
    },
  } as unknown as AnalyserNode);
  assert.ok(calculateVoiceVolume(bin40Only(16000), 150) > 0);
  assert.equal(calculateVoiceVolume(bin40Only(48000), 150), 0);
}

// 2. Controlled Silero MicVAD + browser transport fixture (no microphone, playback, or WASM model invoked).
let now = 1_000;
let playing = false;
let externalPlaying = false;
let tracksStopped = 0;
let getUserMediaCalls = 0;
let throwOnCreateVad = false;
let getUserMediaOverride: ((constraints?: MediaStreamConstraints) => Promise<any>) | null = null;
let enumerateDevicesOverride: (() => Promise<MediaDeviceInfo[]>) | null = null;
let fetchOverride: ((url: string, options?: RequestInit) => Promise<Response>) | null = null;
const requests: { url: URL; bytes: Uint8Array; signal?: AbortSignal | null }[] = [];

class FakeVad {
  started = false;
  paused = false;
  destroyed = false;
  frameOptions: Partial<FrameProcessorOptions>;

  constructor(public opts: Partial<RealTimeVADOptions>) {
    this.frameOptions = {
      positiveSpeechThreshold: opts.positiveSpeechThreshold,
      negativeSpeechThreshold: opts.negativeSpeechThreshold,
      minSpeechMs: opts.minSpeechMs,
    };
  }

  async start() {
    if (this.opts.getStream) {
      await this.opts.getStream();
    }
    this.started = true;
    this.paused = false;
  }

  async pause() {
    this.paused = true;
    if (this.opts.pauseStream) {
      await this.opts.pauseStream({} as MediaStream);
    }
  }

  async destroy() {
    this.destroyed = true;
    this.started = false;
  }

  setOptions(update: Partial<FrameProcessorOptions>) {
    this.frameOptions = { ...this.frameOptions, ...update };
  }

  emitSpeechStart() {
    void this.opts.onSpeechStart?.();
  }

  emitSpeechRealStart() {
    void this.opts.onSpeechRealStart?.();
  }

  emitMisfire() {
    void this.opts.onVADMisfire?.();
  }

  emitSpeechEnd(samples: Float32Array) {
    void this.opts.onSpeechEnd?.(samples);
  }
}

const createdVads: FakeVad[] = [];

const originalGlobals = new Map(
  ['window', 'document', 'navigator', 'fetch', 'Audio', 'MediaMetadata'].map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]),
);
const originalNow = Date.now;

function setGlobal(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

async function settle(condition: () => boolean) {
  for (let turn = 0; turn < 60; turn += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('Expected lifecycle handoff did not arrive');
}

const defaultWindow = Object.assign(new EventTarget(), {
  isSecureContext: true,
  location: { origin: 'http://127.0.0.1:4321' },
  setTimeout,
  clearTimeout,
});
const mockDocument = Object.assign(new EventTarget(), {
  visibilityState: 'visible' as DocumentVisibilityState,
});
const mockMediaDevices = Object.assign(new EventTarget(), {
  async getUserMedia(constraints?: MediaStreamConstraints) {
    getUserMediaCalls += 1;
    if (getUserMediaOverride) return getUserMediaOverride(constraints);
    return {
      getAudioTracks: () => [{ label: 'Handy Recorder stereo mix Analog Stereo' }],
      getTracks: () => [{ stop() { tracksStopped += 1; } }],
    };
  },
  async enumerateDevices() {
    if (enumerateDevicesOverride) return enumerateDevicesOverride();
    return [];
  },
});
setGlobal('window', defaultWindow);
setGlobal('document', mockDocument);
setGlobal('navigator', {
  mediaDevices: mockMediaDevices,
});
setGlobal('fetch', async (url: string, options?: RequestInit) => {
  if (fetchOverride) return fetchOverride(url, options);
  if (url === '/api/activity-ping') return Response.json({});
  const target = new URL(url, 'http://fixture.invalid');
  assert.equal(target.pathname, '/api/stt');
  assert.equal(target.searchParams.get('format'), 'wav');
  requests.push({
    url: target,
    bytes: new Uint8Array(options!.body as ArrayBuffer),
    signal: options?.signal,
  });
  return Response.json({ transcript: 'Yes', turnComplete: true });
});
Date.now = () => now;

const {
  concatFloat32Segments,
  encodePcm16Wav,
  isHeadsetAudioLabel,
  isVirtualMonitorAudioLabel,
  useMicrophone,
} = await import('./useMicrophone.js');

const createVad = async (opts: Partial<RealTimeVADOptions>) => {
  if (throwOnCreateVad) throw new Error('Simulated VAD init failure');
  const inst = new FakeVad(opts);
  createdVads.push(inst);
  return inst;
};

// Pure helper checks: WAV framing, segment concatenation, and PulseAudio monitor bypass.
{
  assert.equal(isVirtualMonitorAudioLabel('Monitor of Built-in Audio Analog Stereo'), true);
  assert.equal(isVirtualMonitorAudioLabel('alsa_output.pci.monitor'), true);
  assert.equal(isVirtualMonitorAudioLabel('Handy Recorder stereo mix Analog Stereo'), false);

  assert.equal(isHeadsetAudioLabel("Greg's AirPods Pro"), true);
  assert.equal(isHeadsetAudioLabel('Bluetooth headset (Hands-Free)'), true);
  assert.equal(isHeadsetAudioLabel('bluez_input.AC_80_0A.0'), true);
  assert.equal(isHeadsetAudioLabel('Monitor of AirPods Pro'), false, 'speaker monitor must never match headset input');
  assert.equal(isHeadsetAudioLabel('iPhone Microphone'), false);
  assert.equal(isHeadsetAudioLabel('Handy Recorder stereo mix Analog Stereo'), false);

  const merged = concatFloat32Segments([new Float32Array([0.1, 0.2]), new Float32Array([0.3])]);
  assert.equal(merged.length, 3);

  const wav = new Uint8Array(encodePcm16Wav(new Float32Array(8000), 16000));
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(wav.subarray(8, 12)).toString('ascii'), 'WAVE');
  assert.equal(wav.byteLength, 44 + 16000);
}

const delivered: { text: string; autoSend: boolean }[] = [];
const systemNotices: string[] = [];
let bargeIns = 0;

const mic = useMicrophone({
  getTTSPlaying: () => playing,
  getExternalTTSPlaying: () => externalPlaying,
  onBargeIn: () => {
    bargeIns += 1;
    playing = false;
  },
  onTranscript: (text, meta) => {
    delivered.push({ text, autoSend: Boolean(meta?.autoSend) });
  },
  onSystemMessage: (msg) => {
    systemNotices.push(msg);
  },
  isComponentMounted: () => true,
  createVad,
});

try {
  // Superseded split-brain & dead exports must remain absent.
  for (const deadKey of [
    'isContinuousMode',
    'toggleContinuousMode',
    'suspendContinuousForTTS',
    'resumeContinuousAfterTTS',
    'setSTTBackend',
    'getSTTBackend',
    'isNativeSpeechAvailable',
    'queuedMessage',
    'whisperStatus',
  ]) {
    assert.equal(deadKey in mic, false, `superseded export ${deadKey} must be removed`);
  }

  // 3. Single-tap dictation: captures 16 kHz WAV with autoSend=false and releases stream tracks on completion.
  const tracksBeforeDictation = tracksStopped;
  await mic.startMic();
  assert.equal(get(mic.isRecording), true);
  const dictationVad = createdVads.at(-1)!;
  dictationVad.emitSpeechEnd(new Float32Array(8000)); // 500 ms @ 16 kHz
  await settle(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { text: 'Yes', autoSend: false });
  assert.equal(requests[0]!.url.searchParams.get('checkTurn'), null);
  assert.equal(dictationVad.destroyed, true);
  assert.equal(tracksStopped, tracksBeforeDictation + 1);
  assert.equal(get(mic.isRecording), false);

  // Short noise below minDurationMs is ignored without uploading to /api/stt.
  const reqBeforeShort = requests.length;
  await mic.startMic();
  createdVads.at(-1)!.emitSpeechEnd(new Float32Array(1600)); // 100 ms < 220 ms
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(requests.length, reqBeforeShort);

  // 4. Live Conversation mode + Smart Turn v3 semantic endpointing + 1-word answers ("Yes").
  let turnResponses: Array<{ transcript: string; turnComplete: boolean }> = [
    { transcript: '', turnComplete: false }, // mid-thought pause ("Walk over to the...")
    { transcript: 'Yes', turnComplete: true }, // completed thought (even 1-word answer!)
  ];
  fetchOverride = async (url, options) => {
    if (url === '/api/activity-ping') return Response.json({});
    const target = new URL(url, 'http://fixture.invalid');
    requests.push({
      url: target,
      bytes: new Uint8Array(options!.body as ArrayBuffer),
      signal: options?.signal,
    });
    const next = turnResponses.shift() ?? { transcript: 'Fallback', turnComplete: true };
    return Response.json(next);
  };

  const gumBeforeConv = getUserMediaCalls;
  mic.toggleConversationMode();
  await settle(() => createdVads.length === 3 && createdVads.at(-1)!.started);
  assert.equal(get(mic.isConversationMode), true);
  assert.equal(getUserMediaCalls, gumBeforeConv + 1);
  const convVad = createdVads.at(-1)!;

  // First segment pauses mid-thought -> Smart Turn returns turnComplete=false -> holds audio without delivering
  convVad.emitSpeechStart();
  assert.equal(get(mic.isRecording), true);
  convVad.emitSpeechEnd(new Float32Array(6400)); // 400 ms
  await settle(() => requests.length === reqBeforeShort + 1);
  assert.equal(requests.at(-1)!.url.searchParams.get('checkTurn'), '1');
  assert.equal(delivered.length, 1, 'incomplete mid-thought pause must wait for user continuation');

  // User continues speaking -> second segment merges with first (400ms + 400ms = 800ms = 25644 WAV bytes) and delivers 1-word "Yes"!
  convVad.emitSpeechStart();
  convVad.emitSpeechEnd(new Float32Array(6400));
  await settle(() => delivered.length === 2);
  assert.equal(requests.at(-1)!.bytes.byteLength, 44 + 12800 * 2, 'continuation must merge held + new PCM segments');
  assert.deepEqual(delivered[1], { text: 'Yes', autoSend: true });
  assert.equal(getUserMediaCalls, gumBeforeConv + 1, 'Live Conversation must keep stream open without getUserMedia thrashing');

  // 5. Hands-free Voice Barge-In during local browser TTS!
  playing = true;
  externalPlaying = false;
  mic.syncAssistantSpeechState();
  assert.equal(convVad.frameOptions.positiveSpeechThreshold, 0.8, 'browser TTS raises Silero threshold for clean barge-in');
  assert.equal(get(mic.conversationState), 'assistant_speaking');

  // Brief <260ms speaker transient (onSpeechStart + onVADMisfire without onSpeechRealStart) does NOT false-barge-in
  convVad.emitSpeechStart();
  assert.equal(bargeIns, 0);
  convVad.emitMisfire();
  assert.equal(bargeIns, 0);

  // Sustained human interruption triggers onSpeechRealStart -> fires onBargeIn() immediately and transcribes interruption!
  turnResponses = [{ transcript: 'Hold on, look left instead.', turnComplete: true }];
  convVad.emitSpeechStart();
  convVad.emitSpeechRealStart();
  assert.equal(bargeIns, 1, 'sustained human voice must interrupt browser TTS immediately');
  assert.equal(convVad.frameOptions.positiveSpeechThreshold, 0.5, 'barge-in restores normal listening sensitivity');
  convVad.emitSpeechEnd(new Float32Array(8000));
  await settle(() => delivered.length === 3);
  assert.deepEqual(delivered[2], { text: 'Hold on, look left instead.', autoSend: true });

  // 6. External Body Control robot speech suppresses room self-echo WITHOUT tearing down MediaStream!
  playing = true;
  externalPlaying = true;
  mic.syncAssistantSpeechState();
  const reqBeforeRobotEcho = requests.length;
  convVad.emitSpeechStart();
  convVad.emitSpeechRealStart();
  convVad.emitSpeechEnd(new Float32Array(9600));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(requests.length, reqBeforeRobotEcho, 'external robot speaker audio must never be transcribed as user speech');
  assert.equal(getUserMediaCalls, gumBeforeConv + 1, 'external speech gating must not tear down MediaStream');

  // Exit Live Conversation mode after reverb tail
  playing = false;
  externalPlaying = false;
  now += 500;
  mic.syncAssistantSpeechState();
  mic.toggleConversationMode();
  assert.equal(get(mic.isConversationMode), false);
  assert.equal(convVad.destroyed, true);
  fetchOverride = null;

  // 7. PipeWire/PulseAudio "Monitor of ..." virtual loopback bypasses to real hardware mic.
  const monitorIntercepted: string[] = [];
  getUserMediaOverride = async (constraints) => {
    const exactId = (constraints?.audio as any)?.deviceId?.exact;
    if (!exactId) {
      return {
        getAudioTracks: () => [{ label: 'Monitor of Built-in Audio Analog Stereo' }],
        getTracks: () => [{ stop() { monitorIntercepted.push('monitor'); tracksStopped += 1; } }],
      };
    }
    return {
      getAudioTracks: () => [{ label: 'Handy Recorder stereo mix Analog Stereo' }],
      getTracks: () => [{ stop() { tracksStopped += 1; } }],
    };
  };
  enumerateDevicesOverride = async () => [
    { kind: 'audioinput', deviceId: 'mon0', label: 'Monitor of Built-in Audio Analog Stereo', groupId: 'g0', toJSON: () => ({}) },
    { kind: 'audioinput', deviceId: 'zoom-h4', label: 'Handy Recorder stereo mix Analog Stereo', groupId: 'g1', toJSON: () => ({}) },
  ];
  await mic.startMic();
  assert.deepEqual(monitorIntercepted, ['monitor'], 'virtual speaker monitor track must be rejected in favor of hardware mic');
  mic.stopMic();
  await new Promise<void>((r) => setImmediate(r));
  getUserMediaOverride = null;
  enumerateDevicesOverride = null;

  // 8. Concurrent startMic guard + cleanup on VAD initialization failure.
  let resolveMicPermission!: (stream: any) => void;
  const beforeGumCalls = getUserMediaCalls;
  getUserMediaOverride = () => new Promise((resolve) => { resolveMicPermission = resolve; });
  const startA = mic.startMic();
  const startB = mic.startMic();
  assert.equal(getUserMediaCalls, beforeGumCalls + 1, 'concurrent startMic must not call getUserMedia twice');
  const tracksBeforeFail = tracksStopped;
  throwOnCreateVad = true;
  resolveMicPermission({
    getAudioTracks: () => [{ label: 'Mic' }],
    getTracks: () => [{ stop() { tracksStopped += 1; } }],
  });
  await Promise.all([startA, startB]);
  throwOnCreateVad = false;
  getUserMediaOverride = null;
  assert.equal(tracksStopped, tracksBeforeFail + 1, 'stream tracks must be stopped if VAD creation throws');

  // 9. Late getUserMedia resolution after cleanup() releases tracks immediately & aborts in-flight STT fetches.
  let resolveLateStream!: (stream: any) => void;
  let mounted2 = true;
  const mic2 = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript() {},
    onSystemMessage() {},
    isComponentMounted: () => mounted2,
    createVad,
  });
  getUserMediaOverride = () => new Promise((resolve) => { resolveLateStream = resolve; });
  const pendingStart = mic2.startMic();
  const tracksBeforeLate = tracksStopped;
  mounted2 = false;
  mic2.cleanup();
  resolveLateStream({
    getAudioTracks: () => [{ label: 'Mic' }],
    getTracks: () => [{ stop() { tracksStopped += 1; } }],
  });
  await pendingStart;
  getUserMediaOverride = null;
  assert.equal(tracksStopped, tracksBeforeLate + 1, 'late getUserMedia after cleanup must release tracks');

  let mounted4 = true;
  let sttSignal: AbortSignal | undefined;
  const transcripts4: string[] = [];
  const mic4 = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript: (t) => transcripts4.push(t),
    onSystemMessage() {},
    isComponentMounted: () => mounted4,
    createVad,
  });
  await mic4.startMic();
  fetchOverride = (url, opts) => {
    if (url === '/api/activity-ping') return Promise.resolve(Response.json({}));
    sttSignal = opts?.signal ?? undefined;
    return new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  };
  createdVads.at(-1)!.emitSpeechEnd(new Float32Array(8000));
  await settle(() => Boolean(sttSignal));
  mounted4 = false;
  mic4.cleanup();
  fetchOverride = null;
  assert.equal(sttSignal?.aborted, true, 'cleanup must abort in-flight /api/stt fetch');
  assert.equal(transcripts4.length, 0);

  // 10. MediaSession silentAudio lifecycle & React Native WebView bridge security + turn restart.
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
    createVad,
  });
  micMedia.setupMediaSession();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(createdAudios.length, 1);
  assert.equal(createdAudios[0]!.paused, false);
  micMedia.disableMediaSession();
  assert.equal(createdAudios[0]!.paused, true);
  assert.equal(createdAudios[0]!.src, '');
  assert.equal(handlers.play, null);
  micMedia.cleanup();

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
    setGlobal('window', mobileWindow);
    setGlobal('document', new EventTarget());
    const mobileTranscripts: { text: string; autoSend: boolean }[] = [];
    const mobileMic = useMicrophone({
      getTTSPlaying: () => false,
      onTranscript: (t, m) => mobileTranscripts.push({ text: t, autoSend: Boolean(m?.autoSend) }),
      onSystemMessage() {},
      isComponentMounted: () => true,
      createVad,
    });
    assert.equal(mobileMic.isMobileDevice(), true);
    mobileMic.toggleConversationMode();
    assert.deepEqual(postedToRN, [{ type: 'speech-start' }]);

    // Untrusted cross-origin message rejected
    mobileWindow.dispatchEvent(
      Object.assign(new Event('message'), {
        origin: 'https://evil.example',
        source: {} as Window,
        data: JSON.stringify({ type: 'speech-result', transcript: 'injected', isFinal: true }),
      }),
    );
    assert.deepEqual(mobileTranscripts, []);

    // Trusted WebView message delivers transcript and restarts after cooldown
    const gumBeforeMobile = getUserMediaCalls;
    mobileWindow.dispatchEvent(
      Object.assign(new Event('message'), {
        origin: '',
        source: null,
        data: JSON.stringify({ type: 'speech-result', transcript: 'hello mobile', isFinal: true }),
      }),
    );
    assert.deepEqual(mobileTranscripts, [{ text: 'hello mobile', autoSend: true }]);

    const runNextRestartTimer = () => {
      const entry = [...scheduledTimers.entries()].find(([, t]) => t.delay <= 2000);
      assert.ok(entry, 'expected mobile restart timer');
      scheduledTimers.delete(entry[0]);
      now += entry[1].delay;
      entry[1].fn();
    };
    runNextRestartTimer();
    runNextRestartTimer();
    assert.equal(postedToRN.filter((m) => m.type === 'speech-start').length, 2);
    assert.equal(getUserMediaCalls, gumBeforeMobile);

    mobileMic.cleanup();
    assert.equal(scheduledTimers.size, 0, 'cleanup() must clear all tracked timers');
  } finally {
    setGlobal('setTimeout', originalSetTimeout);
    setGlobal('clearTimeout', originalClearTimeout);
  }

  // 11. Bluetooth headset preference, mid-session attach/remove hot-swap, and Screen WakeLock lifecycle.
  setGlobal('window', defaultWindow);
  setGlobal('document', mockDocument);
  mockDocument.visibilityState = 'visible';

  class FakeWakeLockSentinel extends EventTarget {
    released = false;
    async release() {
      if (!this.released) {
        this.released = true;
        this.dispatchEvent(new Event('release'));
      }
    }
  }
  const acquiredSentinels: FakeWakeLockSentinel[] = [];
  (globalThis.navigator as any).wakeLock = {
    async request(type: string) {
      assert.equal(type, 'screen');
      const sentinel = new FakeWakeLockSentinel();
      acquiredSentinels.push(sentinel);
      return sentinel;
    },
  };

  class FakeAudioTrack extends EventTarget {
    readyState: MediaStreamTrackState = 'live';
    constructor(
      public label: string,
      public deviceId: string,
    ) {
      super();
    }
    getSettings() {
      return { deviceId: this.deviceId };
    }
    stop() {
      this.readyState = 'ended';
      tracksStopped += 1;
    }
  }

  let availableDevices: MediaDeviceInfo[] = [
    { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Microphone', groupId: 'g1', toJSON: () => ({}) },
  ];
  let permissionGrantedForLabels = false;
  const activeTracksOpened: FakeAudioTrack[] = [];

  enumerateDevicesOverride = async () =>
    permissionGrantedForLabels
      ? availableDevices
      : availableDevices.map((d) => ({ ...d, label: '' }));

  getUserMediaOverride = async (constraints) => {
    permissionGrantedForLabels = true;
    const exactId = (constraints?.audio as any)?.deviceId?.exact as string | undefined;
    const chosen = exactId
      ? availableDevices.find((d) => d.deviceId === exactId) ?? availableDevices[0]!
      : availableDevices[0]!; // Simulates iOS Safari returning Built-in Mic on unconstrained getUserMedia
    const track = new FakeAudioTrack(chosen.label, chosen.deviceId);
    activeTracksOpened.push(track);
    return {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    };
  };

  // 11a. First-grant iOS Safari scenario: AirPods already connected before mic permission granted -> upgrades to AirPods!
  availableDevices = [
    { kind: 'audioinput', deviceId: 'iphone-mic', label: 'iPhone Microphone', groupId: 'g1', toJSON: () => ({}) },
    { kind: 'audioinput', deviceId: 'airpods-bt', label: "Greg's AirPods Pro", groupId: 'g2', toJSON: () => ({}) },
  ];
  permissionGrantedForLabels = false;

  const btTranscripts: { text: string; autoSend: boolean }[] = [];
  const micBt = useMicrophone({
    getTTSPlaying: () => false,
    onTranscript: (t, m) => btTranscripts.push({ text: t, autoSend: Boolean(m?.autoSend) }),
    onSystemMessage() {},
    isComponentMounted: () => true,
    createVad,
  });

  await micBt.startMic();
  assert.equal(activeTracksOpened.at(-1)?.deviceId, 'airpods-bt', 'post-grant enumeration must upgrade from iPhone Mic to AirPods');
  assert.equal(activeTracksOpened[0]?.readyState, 'ended', 'temporary built-in track must be stopped on headset upgrade');
  micBt.stopMic();
  await new Promise<void>((r) => setImmediate(r));

  // 11b. Live Conversation starts on Built-in Mic -> WakeLock acquired -> user pauses mid-thought -> attaches Bluetooth earbuds -> hot-swaps!
  activeTracksOpened.length = 0;
  availableDevices = [
    { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Microphone', groupId: 'g1', toJSON: () => ({}) },
  ];
  permissionGrantedForLabels = true;

  let hotSwapTurnResponses: Array<{ transcript: string; turnComplete: boolean }> = [
    { transcript: '', turnComplete: false },
    { transcript: 'Switch to earbuds seamlessly', turnComplete: true },
  ];
  fetchOverride = async (url, options) => {
    if (url === '/api/activity-ping') return Response.json({});
    const target = new URL(url, 'http://fixture.invalid');
    requests.push({
      url: target,
      bytes: new Uint8Array(options!.body as ArrayBuffer),
      signal: options?.signal,
    });
    return Response.json(hotSwapTurnResponses.shift() ?? { transcript: 'Done', turnComplete: true });
  };

  const vadsBeforeBtConv = createdVads.length;
  micBt.toggleConversationMode();
  await settle(() => createdVads.length === vadsBeforeBtConv + 1 && createdVads.at(-1)!.started);
  assert.equal(activeTracksOpened.at(-1)?.deviceId, 'builtin-mic');
  assert.equal(acquiredSentinels.length, 1, 'Screen WakeLock must be acquired when Live Conversation starts');
  assert.equal(acquiredSentinels[0]!.released, false);

  // Tab backgrounded -> browser auto-releases sentinel -> tab becomes visible again -> WakeLock automatically re-acquired!
  mockDocument.visibilityState = 'hidden';
  await acquiredSentinels[0]!.release();
  mockDocument.visibilityState = 'visible';
  mockDocument.dispatchEvent(new Event('visibilitychange'));
  await settle(() => acquiredSentinels.length === 2);
  assert.equal(acquiredSentinels[1]!.released, false, 'WakeLock must re-acquire when returning to visible tab');

  // User starts a thought on Built-in Mic (400 ms held with turnComplete=false)
  createdVads.at(-1)!.emitSpeechStart();
  createdVads.at(-1)!.emitSpeechEnd(new Float32Array(6400));
  await settle(() => hotSwapTurnResponses.length === 1);

  // Now user attaches Bluetooth earbuds mid-session -> devicechange fires!
  availableDevices = [
    { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Microphone', groupId: 'g1', toJSON: () => ({}) },
    { kind: 'audioinput', deviceId: 'earbuds-bt', label: 'Bluetooth Earbuds Hands-Free', groupId: 'g2', toJSON: () => ({}) },
  ];
  mockMediaDevices.dispatchEvent(new Event('devicechange'));
  await new Promise<void>((r) => setTimeout(r, 360));
  await settle(() => createdVads.length === vadsBeforeBtConv + 2 && createdVads.at(-1)!.started);
  assert.equal(get(micBt.isConversationMode), true, 'Live Conversation must stay active across Bluetooth hot-swap');
  assert.equal(activeTracksOpened.at(-1)?.deviceId, 'earbuds-bt', 'devicechange must hot-swap to newly connected Bluetooth earbuds');

  // User finishes their thought on Bluetooth earbuds -> buffered pre-swap + post-swap PCM segments merge cleanly!
  createdVads.at(-1)!.emitSpeechStart();
  createdVads.at(-1)!.emitSpeechEnd(new Float32Array(6400));
  await settle(() => btTranscripts.length === 1);
  assert.deepEqual(btTranscripts[0], { text: 'Switch to earbuds seamlessly', autoSend: true });
  assert.equal(requests.at(-1)!.bytes.byteLength, 44 + 12800 * 2, 'mid-thought audio must survive Bluetooth hot-swap');

  // 11c. User puts Bluetooth earbuds back in charging case -> active track fires 'ended' -> falls back to Built-in Mic!
  const btTrack = activeTracksOpened.at(-1)!;
  availableDevices = [
    { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Microphone', groupId: 'g1', toJSON: () => ({}) },
  ];
  btTrack.readyState = 'ended';
  btTrack.dispatchEvent(new Event('ended'));
  await new Promise<void>((r) => setTimeout(r, 280));
  await settle(() => createdVads.length === vadsBeforeBtConv + 3 && createdVads.at(-1)!.started);
  assert.equal(get(micBt.isConversationMode), true, 'Live Conversation must stay active when earbuds disconnect');
  assert.equal(activeTracksOpened.at(-1)?.deviceId, 'builtin-mic', 'track ended must fall back to Built-in Microphone');

  // Exiting Live Conversation releases Screen WakeLock and stops hardware mic tracks.
  micBt.toggleConversationMode();
  assert.equal(get(micBt.isConversationMode), false);
  assert.equal(acquiredSentinels.at(-1)!.released, true, 'exiting Live Conversation must release Screen WakeLock');
  assert.equal(activeTracksOpened.at(-1)!.readyState, 'ended');
  micBt.cleanup();
  fetchOverride = null;
  getUserMediaOverride = null;
  enumerateDevicesOverride = null;

  console.log('useMicrophone.spec.ts: Silero VAD, Smart Turn v3, voice barge-in, robot echo gating, Bluetooth hot-swap, WakeLock, cleanup, MediaSession, and mobile bridge passed');
} finally {
  mic.cleanup();
  Date.now = originalNow;
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
}
