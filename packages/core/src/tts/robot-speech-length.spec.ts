import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-long-speech-'));
process.env.METAHUMAN_ROOT = root;
process.env.MH_ENVIRONMENT_SPEECH_SPOOL = path.join(root, 'speech');
const { claimRobotSpeech, stageRobotSpeech, wavToRobotPcm } = await import('./robot-audio.js');
const { prepareRobotSpeechChunks, renderRobotSpeech } = await import('./robot-speech.js');
const { KokoroService } = await import('./providers/kokoro-service.js');
const { prepareEnvironmentCommand, recordEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../environment-interface/store.js');
const { getProfilePaths } = await import('../storage/path-builder.js');
const { persistQueueState } = await import('../queue/queue-persister.js');
const { getQueueManager, resetQueueManager } = await import('../queue/unified-queue-manager.js');
const { eventBus } = await import('../infrastructure/event-bus/client.js');
const configFile = getProfilePaths('fixture').voiceConfig;
fs.mkdirSync(path.dirname(configFile), { recursive: true });
function writeFixtureVoiceConfig(overrides: Record<string, unknown> = {}) {
  fs.writeFileSync(configFile, JSON.stringify({
    tts: {
      provider: 'kokoro',
      outputTarget: 'robot',
      speechDisabled: false,
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, autoFallbackToPiper: false },
      ...overrides,
    },
    cache: { enabled: false, directory: path.join(root, 'cache') },
  }));
}
writeFixtureVoiceConfig();

after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });

function wav(seconds: number): Buffer {
  const audio = Buffer.alloc(44 + seconds * 24_000 * 2);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(24_000, 24); audio.writeUInt32LE(48_000, 28);
  audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  // Nonzero first and last samples make dropped tails observable.
  audio.writeInt16LE(1234, 44); audio.writeInt16LE(2345, audio.length - 2);
  return audio;
}

test('a multi-minute reply survives rendering, admission and claiming intact', async () => {
  const chunk = wav(2);
  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    for (let index = 0; index < 80; index++) yield {
      index, total: 80, text: 'fixture', audio: chunk, isFinal: index === 79, synthesisMs: 0, cacheHit: false,
    };
  });
  try {
    let totalMs = 0;
    let chunks = 0;
    for await (const prepared of prepareRobotSpeechChunks({ username: 'fixture', sessionId: 'robot', text: 'Complete reply.', requestId: 'long-reply' })) {
      assert.equal(prepared.totalChunks, 80);
      const command = prepareEnvironmentCommand(prepared.action, { allowedActions: ['speak'], source: 'system', username: 'fixture' });
      const artifact = claimRobotSpeech(prepared.action.speechArtifactId!)!;
      totalMs += command.input.speechDurationMs;
      chunks++;
      assert.equal(artifact.pcm.length, 2_000 * 32);
      assert.equal(artifact.pcm.readInt16LE(artifact.pcm.length - 2), wavToRobotPcm(chunk).readInt16LE(63_998));
      assert.equal(claimRobotSpeech(artifact.id), null);
    }
    assert.equal(chunks, 80);
    assert.equal(totalMs, 160_000);
  } finally { synthesis.mock.restore(); }
});

test('a single long WAV has no artificial chunk-size ceiling', () => {
  const pcm = wavToRobotPcm(wav(90)); // Former limit: 2 MiB per WAV.
  assert.equal(pcm.length, 90 * 32_000);
  assert.equal(pcm.readInt16LE(0), 1234);
  assert.ok(pcm.readInt16LE(pcm.length - 2) > 0);
  assert.throws(() => wavToRobotPcm(Buffer.alloc(20)), /truncated/);
});

test('waiting replies survive long playback and orphan audio is still cleaned', () => {
  const replies = Array.from({ length: 6 }, () => stageRobotSpeech({ pcm: Buffer.alloc(640), durationMs: 20 }));
  assert.equal(fs.readdirSync(path.join(root, 'speech')).length, 6); // Former limit: 4.
  const orphan = stageRobotSpeech({ pcm: Buffer.alloc(640), durationMs: 20 });
  const old = new Date(Date.now() - 10 * 60_000);
  for (const reply of [...replies, orphan]) fs.utimesSync(path.join(root, 'speech', `${reply.id}.pcm`), old, old);
  persistQueueState({ items: replies.map((reply, index) => ({ id: `job-${index}`, type: 'environment_command',
    state: 'queued', input: { type: 'speak', speechArtifactId: reply.id } })), history: [],
    durableReceipts: [], bodyOwners: {}, lastUpdated: new Date().toISOString() } as any);
  const next = stageRobotSpeech({ pcm: Buffer.alloc(640), durationMs: 20 });
  for (const reply of replies) assert.deepEqual(claimRobotSpeech(reply.id)?.pcm, reply.pcm);
  assert.equal(claimRobotSpeech(orphan.id), null);
  assert.ok(claimRobotSpeech(next.id));
});


test('first audio is available before later synthesis; abort does not admit a later chunk', async () => {
  const controller = new AbortController();
  let secondRequested = false;
  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    yield { index: 0, total: 2, audio: wav(1), text: 'first', isFinal: false, synthesisMs: 0, cacheHit: false };
    secondRequested = true;
    controller.abort(new DOMException('Explicit cancellation', 'AbortError'));
    yield { index: 1, total: 2, audio: wav(1), text: 'last', isFinal: true, synthesisMs: 0, cacheHit: false };
  });
  try {
    const iterator = prepareRobotSpeechChunks({ username: 'fixture', sessionId: 'robot', text: 'Complete reply.',
      requestId: 'early-audio', signal: controller.signal });
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(secondRequested, false);
    assert.equal(claimRobotSpeech(first.value!.action.speechArtifactId!)!.durationMs, 1000);
    await assert.rejects(iterator.next(), { name: 'AbortError' });
  } finally { synthesis.mock.restore(); }
});

test('robotVolumePercent applies fixed linear gain across chunks without per-chunk pumping', async () => {
  writeFixtureVoiceConfig({ robotVolumePercent: 50 });
  const quiet = wav(1);
  quiet.writeInt16LE(1_000, 44);
  const loud = wav(1);
  loud.writeInt16LE(10_000, 44);
  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    yield { index: 0, total: 2, audio: quiet, text: 'quiet', isFinal: false, synthesisMs: 0, cacheHit: false };
    yield { index: 1, total: 2, audio: loud, text: 'loud', isFinal: true, synthesisMs: 0, cacheHit: false };
  });
  try {
    const firstSamples: number[] = [];
    for await (const prepared of prepareRobotSpeechChunks({
      username: 'fixture', sessionId: 'robot', text: 'Quiet then loud.', requestId: 'volume-ratio',
    })) {
      const artifact = claimRobotSpeech(prepared.action.speechArtifactId!)!;
      firstSamples.push(artifact.pcm.readInt16LE(0));
    }
    assert.deepEqual(firstSamples, [500, 5_000]);
  } finally {
    synthesis.mock.restore();
    writeFixtureVoiceConfig();
  }
});

test('prepareRobotSpeechChunks aborts before synthesis when speech is disabled or outputTarget is local', async () => {
  let synthesized = false;
  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    synthesized = true;
    yield { index: 0, total: 1, audio: wav(1), text: 'nope', isFinal: true, synthesisMs: 0, cacheHit: false };
  });
  try {
    writeFixtureVoiceConfig({ speechDisabled: true });
    const disabledIter = prepareRobotSpeechChunks({ username: 'fixture', sessionId: 'robot', text: 'Blocked.', requestId: 'disabled-1' });
    await assert.rejects(disabledIter.next(), { name: 'AbortError' });
    assert.equal(synthesized, false);

    writeFixtureVoiceConfig({ speechDisabled: false, outputTarget: 'local' });
    const localIter = prepareRobotSpeechChunks({ username: 'fixture', sessionId: 'robot', text: 'Blocked.', requestId: 'local-1' });
    await assert.rejects(localIter.next(), { name: 'AbortError' });
    assert.equal(synthesized, false);
  } finally {
    synthesis.mock.restore();
    writeFixtureVoiceConfig();
  }
});

test('renderRobotSpeech stops synthesizing remaining chunks and discards artifact when admission is cancelled', async () => {
  writeFixtureVoiceConfig();
  resetQueueManager();
  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'robot',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak'] },
    state: { adapterConnected: true, body: { authenticated: true, speakerReady: true } },
  });
  // Seed a cancelled chunk for the same requestId so new chunks for that requestId are admitted cancelled
  const manager = getQueueManager();
  const prior = manager.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    username: 'fixture',
    resource: 'environment-speech:robot',
    input: { type: 'speak', sessionId: 'robot', id: 'prior-cancel', metadata: { speechRequestId: 'cancelled-req', speechChunkIndex: 0 } },
  });
  manager.cancel(prior.id, 'Preempted');

  let chunksYielded = 0;
  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    chunksYielded += 1;
    yield { index: 0, total: 2, audio: wav(1), text: 'first', isFinal: false, synthesisMs: 0, cacheHit: false };
    chunksYielded += 1;
    yield { index: 1, total: 2, audio: wav(1), text: 'second', isFinal: true, synthesisMs: 0, cacheHit: false };
  });
  try {
    await assert.rejects(
      () => renderRobotSpeech({ username: 'fixture', sessionId: 'robot', text: 'Two chunks.', requestId: 'cancelled-req' }),
      { name: 'AbortError' },
    );
    assert.equal(chunksYielded, 1, 'must stop synthesizing after cancelled chunk admission');
    const remainingSpoolFiles = fs.readdirSync(path.join(root, 'speech')).filter(f => f.endsWith('.pcm'));
    assert.equal(remainingSpoolFiles.length, 0, 'cancelled chunk artifact must be discarded');
  } finally {
    synthesis.mock.restore();
    resetQueueManager();
  }
});
