import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { useTTS } from './useTTS.js';

const tts = useTTS();
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalSetTimeout = globalThis.setTimeout;
const encoder = new TextEncoder();
const sources: FakeSource[] = [];
const requests: Record<string, unknown>[] = [];
let controller!: ReadableStreamDefaultController<Uint8Array>;
let requested: (() => void) | undefined;
let started: (() => void) | undefined;
let pollTimers = 0;
let contextTime = 0;
let streamCancelCount = 0;
let contextSuspendedAndStuck = false;

class FakeSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startAt = -1;
  stopped = false;
  connect() {}
  start(at: number) { this.startAt = at; sources.push(this); started?.(); }
  stop() { this.stopped = true; this.onended?.(); }
}
class FakeContext {
  get state() { return contextSuspendedAndStuck ? 'suspended' : 'running'; }
  get currentTime() { return contextTime; }
  destination = {};
  resume() {
    return contextSuspendedAndStuck ? new Promise<void>(() => {}) : Promise.resolve();
  }
  async close() {}
  async decodeAudioData() { return { duration: 1 }; }
  createBufferSource() { return new FakeSource(); }
}
function emit(data: Record<string, unknown>) {
  controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
}
function audio(index: number, total = 2) {
  emit({ chunk_index: index, total_sentences: total, audio_base64: 'AQ==', is_final: index === total - 1 });
}
async function begin(id: string, provider = 'kokoro') {
  const requestReady = new Promise<void>(resolve => { requested = resolve; });
  const outcome = tts.speak('Hello! The second phrase is still being synthesized.', {
    provider, voice: 'af_heart', langCode: 'a', speed: 0.9,
    streaming: true, requestId: id,
  });
  await requestReady;
  return { outcome };
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

globalThis.window = Object.assign(new EventTarget(), { AudioContext: FakeContext }) as unknown as Window & typeof globalThis;
globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
  if (delay === 50) pollTimers += 1;
  return originalSetTimeout(callback, delay, ...args);
}) as typeof setTimeout;
globalThis.fetch = async (input, init) => {
  if (String(input).endsWith('/api/tts-stream')) {
    requests.push(JSON.parse(String(init?.body)));
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        init?.signal?.addEventListener('abort', () => {
          try { value.error(new DOMException('Aborted', 'AbortError')); } catch {}
        }, { once: true });
      },
      cancel() {
        streamCancelCount += 1;
      },
    });
    requested?.();
    return new Response(body);
  }
  throw new Error(`Unexpected preview request: ${input}`);
};

try {
  const first = await begin('preview-first');
  const firstScheduled = new Promise<void>(resolve => { started = resolve; });
  audio(0);
  await firstScheduled;
  assert.equal(sources.length, 1, 'first phrase plays before the server produces the second');
  assert.equal(get(tts.isLoading), false);
  assert.equal(requests[0]?.text, 'Hello! The second phrase is still being synthesized.');
  assert.equal(requests[0]?.voice, 'af_heart');
  assert.equal(requests[0]?.langCode, 'a');
  assert.equal(requests[0]?.speed, 0.9);
  assert.equal('pitchShift' in requests[0]!, false, 'dead pitchShift field must not be sent');

  contextTime = 0.25;
  const secondScheduled = new Promise<void>(resolve => { started = resolve; });
  audio(1);
  await secondScheduled;
  assert.equal(sources[1]!.startAt, sources[0]!.startAt + 1, 'buffered audio is scheduled contiguously');
  emit({ event: 'complete', total_chunks: 2 });
  controller.close();
  let settled = false;
  void first.outcome.then(() => { settled = true; });
  await turn();
  assert.equal(settled, false, 'HTTP completion must not acknowledge unfinished playback');
  assert.equal(pollTimers, 0, 'waiting for audio completion must use events, not a polling timer');
  sources[0]!.onended?.();
  await turn();
  assert.equal(settled, false, 'the second buffered phrase still owns playback');
  sources[1]!.onended?.();
  assert.equal(await first.outcome, 'completed');

  const interrupted = await begin('preview-interrupted');
  const scheduled = new Promise<void>(resolve => { started = resolve; });
  audio(0, 1);
  await scheduled;
  emit({ event: 'complete', total_chunks: 1 });
  controller.close();
  await turn();
  assert.equal(tts.interruptPlaybackRequest('preview-interrupted'), true);
  assert.equal(await interrupted.outcome, 'interrupted', 'interrupt settles even after the HTTP stream closes');

  const superseded = await begin('preview-superseded');
  const supersededController = controller;
  const newer = await begin('preview-newer');
  assert.equal(await superseded.outcome, 'interrupted');
  assert.equal(get(tts.isStreaming), true, 'old request cleanup must not clear the newer stream state');
  assert.notEqual(controller, supersededController);
  emit({ event: 'complete', total_chunks: 0 });
  controller.close();
  assert.equal(await newer.outcome, 'completed');

  // Verify reader is cancelled/released on mid-stream error before EOF.
  const cancelsBefore = streamCancelCount;
  const midStreamError = await begin('preview-mid-error');
  emit({ event: 'error', error: 'Early mid-stream error' });
  assert.equal(await midStreamError.outcome, 'failed');
  assert.ok(streamCancelCount > cancelsBefore, 'reader must be cancelled in finally on early throw');

  for (const failure of ['missing', 'out-of-order', 'provider-error', 'truncated']) {
    const failed = await begin(`preview-${failure}`);
    if (failure === 'missing') emit({ event: 'complete', total_chunks: 1 });
    else if (failure === 'out-of-order') audio(1);
    else if (failure === 'provider-error') emit({ event: 'error', error: 'Synthetic inference failure' });
    try { controller.close(); } catch {}
    assert.equal(await failed.outcome, 'failed', `${failure} must fail visibly without hanging or acknowledging success`);
  }

  // Verify suspended AudioContext settles via resumeAudioContextWithTimeout in streaming mode.
  contextSuspendedAndStuck = true;
  const blockedCtx = await begin('preview-blocked-ctx');
  audio(0, 1);
  assert.equal(await blockedCtx.outcome, 'failed', 'suspended AudioContext must settle instead of hanging streaming TTS');
  contextSuspendedAndStuck = false;

  console.log('useTTS-streaming.spec.ts: first audio, buffering, event completion, cancellation, isolation and failures passed');
} finally {
  tts.cleanup();
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  if (originalWindow === undefined) delete (globalThis as { window?: Window }).window;
  else globalThis.window = originalWindow;
}
