import assert from 'node:assert/strict';
import { normalizeTextForSpeech, useTTS } from './useTTS.js';

// Exercise the actual preparation and playback owners with controlled transport
// and an inaudible AudioContext. No model, service, profile or robot is invoked.
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const tts = useTTS();
const encoder = new TextEncoder();
const requests = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const pendingHeaderResolvers = new Map<string, { abort: () => void }>();
const sources: Source[] = [];
const createdGains: Gain[] = [];
let syntheses = 0;
const batchBodies: Record<string, unknown>[] = [];
const streamBodies: Record<string, unknown>[] = [];
class Gain {
  gain = { value: 1 };
  connectedTo: unknown = null;
  connect(dest: unknown) { this.connectedTo = dest; }
  disconnect() {}
}
class Source {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  connectedTo: unknown = null;
  connect(dest: unknown) { this.connectedTo = dest; }
  start() { sources.push(this); }
  stop() { this.onended?.(); }
}
class Context {
  state = 'running';
  currentTime = 0;
  destination = { kind: 'speakers' };
  async resume() {}
  async close() {}
  async decodeAudioData() { return { duration: 10 }; }
  createBufferSource() { return new Source(); }
  createGain() {
    const g = new Gain();
    createdGains.push(g);
    return g;
  }
}
async function until(condition: () => boolean) {
  for (let turn = 0; turn < 100; turn++) {
    if (condition()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail('Expected asynchronous handoff did not arrive');
}
function emit(id: string, event: Record<string, unknown>) {
  requests.get(id)!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
}
function audio(id: string) {
  emit(id, { chunk_index: 0, total_sentences: 1, audio_base64: 'AQ==', is_final: true });
}
function finish(id: string) {
  emit(id, { event: 'complete', total_chunks: 1 });
  requests.get(id)!.close();
}
let voiceSettingsFixture: Record<string, unknown> = { provider: 'piper' };
globalThis.window = Object.assign(new EventTarget(), { AudioContext: Context }) as unknown as Window & typeof globalThis;
globalThis.fetch = async (url, init) => {
  if (String(url) === '/api/voice-settings') return Response.json(voiceSettingsFixture);
  if (String(url) === '/api/voice-models') return Response.json({ multiVoice: true, models: ['en_US-amy-medium', 'en_US-ryan-high'] });
  if (String(url) === '/api/tts') {
    syntheses++;
    batchBodies.push(JSON.parse(String(init?.body)));
    return new Response(new Uint8Array([1]));
  }
  assert.equal(String(url), '/api/tts-stream');
  const body = JSON.parse(String(init?.body));
  streamBodies.push(body);
  syntheses++;
  if (body.requestId === 'pending-headers') {
    return await new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      pendingHeaderResolvers.set(body.requestId, { abort: onAbort });
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    requests.set(body.requestId, controller);
    init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
  } }));
};

try {
  const first = tts.prepareSpeech('First queued utterance.', { provider: 'kokoro', requestId: 'first' });
  const second = tts.prepareSpeech('Second queued utterance.', { provider: 'kokoro', requestId: 'second' });
  const playingFirst = tts.speak(first.text, { requestId: 'first', prepared: first });
  await until(() => requests.has('first'));
  audio('first');
  await until(() => sources.length === 1);
  assert.equal(requests.has('second'), false, 'synthesis retains admission order');
  finish('first');
  await until(() => requests.has('second'));
  audio('second');
  finish('second');
  await second.finished;
  assert.equal(sources.length, 1, 'the second utterance is prepared while the first still owns playback');
  sources[0]!.onended?.();
  assert.equal(await playingFirst, 'completed');
  const playingSecond = tts.speak(second.text, { requestId: 'second', prepared: second });
  await until(() => sources.length === 2);
  assert.equal(syntheses, 2, 'playback consumes prepared audio without another synthesis');
  sources[1]!.onended?.();
  assert.equal(await playingSecond, 'completed');

  const cancelled = tts.prepareSpeech('Cancelled preparation.', { provider: 'kokoro', requestId: 'cancelled' });
  const following = tts.prepareSpeech('Preparation after cancellation.', { provider: 'kokoro', requestId: 'following' });
  await until(() => requests.has('cancelled'));
  cancelled.cancel();
  assert.equal(await tts.speak(cancelled.text, { prepared: cancelled }), 'interrupted');
  await until(() => requests.has('following'));
  audio('following');
  finish('following');
  await following.finished;
  following.cancel();
  assert.equal(await tts.speak(following.text, { prepared: following }), 'interrupted');
  assert.equal(sources.length, 2, 'interrupted preparation cannot later play, even after all audio was buffered');

  // Interrupting while prepared.result is still waiting for headers must immediately cancel the prepared stream.
  const pendingHeaders = tts.prepareSpeech('Slow server headers.', { provider: 'kokoro', requestId: 'pending-headers' });
  const speakingPending = tts.speak(pendingHeaders.text, { requestId: 'pending-headers', prepared: pendingHeaders });
  await until(() => pendingHeaderResolvers.has('pending-headers'));
  tts.interruptPlayback('interrupted');
  assert.equal(pendingHeaders.signal.aborted, true, 'interruptPlayback must immediately cancel in-flight prepared stream');
  assert.equal(await speakingPending, 'interrupted');

  const broken = tts.prepareSpeech('Transport failure.', { provider: 'kokoro', requestId: 'broken' });
  await until(() => requests.has('broken'));
  requests.get('broken')!.error(new Error('Synthetic connection failure'));
  await broken.finished;
  assert.equal(await tts.speak(broken.text, { prepared: broken }), 'failed');
  assert.equal(sources.length, 2, 'failed transport cannot report successful playback');

  const batch = tts.prepareSpeech('Batch provider preparation.', { provider: 'piper', requestId: 'batch' });
  await batch.finished;
  const requestsBeforePlayback = syntheses;
  const batchPlayback = tts.speak(batch.text, { requestId: 'batch', prepared: batch });
  await until(() => sources.length === 3);
  sources[2]!.onended?.();
  assert.equal(await batchPlayback, 'completed');
  assert.equal(syntheses, requestsBeforePlayback, 'batch playback also consumes its preparation without another synthesis');
  assert.deepEqual(batchBodies.at(-1)?.models, ['en_US-amy-medium', 'en_US-ryan-high'], 'ordinary profile speech retains every configured logical voice ID');

  const preview = tts.speak('<think>Hidden thought</think>**Exact** preview speech.\n```ignored code```', { provider: 'piper', streaming: false,
    voice: 'en_US-lessac-medium', speed: 1.3, requestId: 'draft-preview' });
  await until(() => sources.length === 4);
  assert.deepEqual(batchBodies.at(-1), { text: 'Exact preview speech.', provider: 'piper', voiceId: 'en_US-lessac-medium', speakingRate: 1.3 },
    'an explicit batch preview honors the existing provider/voice/speed options without profile multi-voice substitution');
  assert.equal('pitchShift' in batchBodies.at(-1)!, false, 'dead pitchShift field must not be sent');
  sources[3]!.onended?.();
  assert.equal(await preview, 'completed');

  const draft = tts.prepareSpeech('Prepared preview.', { provider: 'piper', voice: 'en_US-joe-medium', speed: 0.8 });
  await draft.finished;
  assert.deepEqual(batchBodies.at(-1), { text: 'Prepared preview.', provider: 'piper', voiceId: 'en_US-joe-medium', speakingRate: 0.8 });
  draft.cancel();

  // Prosody punctuation (.,?!:;) must survive speech normalization while unclosed <think> and markdown syntax strip cleanly.
  assert.equal(
    normalizeTextForSpeech('Wait, really? Yes: step 1, step 2; done! `code` **bold** ~~old~~ <think>unclosed'),
    'Wait, really? Yes: step 1, step 2; done! code bold old',
  );

  // Split-mode (provider: 'kokoro', innerProvider: 'kiolec') routes inner mode to batch /api/tts Kiolec WAV
  // while conversation mode uses streaming /api/tts-stream Kokoro, and unsaved kiolec slider previews pass through.
  voiceSettingsFixture = { provider: 'kokoro', innerProvider: 'kiolec' };
  tts.refreshVoiceSettings({ provider: 'kokoro', innerProvider: 'kiolec' });
  const innerPrep = tts.prepareSpeech('Quiet inner reasoning: check joint 3, then step?', {
    mode: 'inner',
    requestId: 'inner-kiolec-1',
  });
  await innerPrep.finished;
  const innerRes = await innerPrep.result;
  assert.equal(innerRes.streaming, false, 'kiolec inner mode uses fast single-WAV batch playback');
  assert.equal(innerRes.provider, 'kiolec');
  assert.equal(innerRes.mode, 'inner');
  assert.deepEqual(batchBodies.at(-1), {
    text: 'Quiet inner reasoning: check joint 3, then step?',
    provider: 'kiolec',
    mode: 'inner',
  });
  const innerPlay = tts.speak(innerPrep.text, { requestId: 'inner-kiolec-1', mode: 'inner', prepared: innerPrep });
  await until(() => sources.length === 5);
  sources[4]!.onended?.();
  assert.equal(await innerPlay, 'completed');

  const kiolecPreview = tts.speak('Previewing Oliver C4 preset!', {
    provider: 'kiolec',
    streaming: false,
    mode: 'inner',
    kiolec: { rootMidiQ2: 100, tempoScaleQ6: 66, warmthTiltQ7: 70, affectModulation: false },
    requestId: 'kiolec-live-preview',
  });
  await until(() => sources.length === 6);
  assert.deepEqual(batchBodies.at(-1), {
    text: 'Previewing Oliver C4 preset!',
    provider: 'kiolec',
    mode: 'inner',
    kiolec: { rootMidiQ2: 100, tempoScaleQ6: 66, warmthTiltQ7: 70, affectModulation: false },
  });
  sources[5]!.onended?.();
  assert.equal(await kiolecPreview, 'completed');

  // Per-feature voice routing, muted feature suppression, and Web Audio GainNode mix balance:
  const mixVolume = {
    masterPercent: 80,
    robotPercent: 90,
    kokoroPercent: 75,
    kiolecPercent: 50,
    piperPercent: 100,
    innerPercent: 50,
  };
  voiceSettingsFixture = {
    provider: 'kiolec',
    innerProvider: 'same',
    featureProviders: { curiosity: 'kokoro', readAloud: 'muted' },
    volume: mixVolume,
  };
  tts.refreshVoiceSettings({
    provider: 'kiolec',
    innerProvider: 'same',
    featureProviders: { curiosity: 'kokoro', readAloud: 'muted' },
    volume: mixVolume,
  });

  // 1) Muted feature ('architecture-map' -> 'readAloud') returns 'suppressed' with zero synthesis requests:
  const synthesesBeforeMuted = syntheses;
  const mutedResult = await tts.speak('Architecture node summary.', {
    source: 'architecture-map',
    requestId: 'muted-read-aloud',
  });
  assert.equal(mutedResult, 'suppressed');
  assert.equal(syntheses, synthesesBeforeMuted, 'muted feature must not issue /api/tts or /api/tts-stream requests');

  // 2) Inner feature ('dreamer') uses Kiolec batch synthesis scaled by master(0.8) * kiolec(0.5) * inner(0.5) = 0.20:
  const gainsBeforeInner = createdGains.length;
  const dreamPlay = tts.speak('Dreaming of neon corridors.', {
    mode: 'inner',
    source: 'dreamer',
    requestId: 'dream-kiolec-mix',
  });
  await until(() => sources.length === 7);
  assert.equal(batchBodies.at(-1)?.provider, 'kiolec');
  assert.equal(batchBodies.at(-1)?.source, 'dreamer');
  assert.equal(createdGains.length, gainsBeforeInner + 1, 'non-unity mix inserts a Web Audio GainNode');
  assert.ok(Math.abs(createdGains.at(-1)!.gain.value - 0.2) < 1e-6, `expected 0.20 gain, got ${createdGains.at(-1)!.gain.value}`);
  sources[6]!.onended?.();
  assert.equal(await dreamPlay, 'completed');

  // 3) Feature override ('curiosity' -> 'kokoro') uses Kokoro streaming scaled by master(0.8) * kokoro(0.75) = 0.60:
  const gainsBeforeCuriosity = createdGains.length;
  const curiosityPlay = tts.speak('Wait, what is behind that desk?', {
    mode: 'conversation',
    source: 'curiosity',
    requestId: 'curiosity-kokoro-mix',
  });
  await until(() => requests.has('curiosity-kokoro-mix'));
  assert.equal(streamBodies.at(-1)?.provider, 'kokoro');
  assert.equal(streamBodies.at(-1)?.source, 'curiosity');
  audio('curiosity-kokoro-mix');
  finish('curiosity-kokoro-mix');
  await until(() => sources.length === 8);
  assert.equal(createdGains.length, gainsBeforeCuriosity + 1);
  assert.ok(Math.abs(createdGains.at(-1)!.gain.value - 0.6) < 1e-6, `expected 0.60 gain, got ${createdGains.at(-1)!.gain.value}`);
  sources[7]!.onended?.();
  assert.equal(await curiosityPlay, 'completed');

  console.log('useTTS-preparation.spec.ts: overlapping preparation, ordered playback, cancellation, failure, split innerProvider, feature routing, and Web Audio GainNode mix passed');
} finally {
  tts.cleanup();
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete (globalThis as { window?: Window }).window;
  else globalThis.window = originalWindow;
}
