import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  claimRobotSpeech,
  combineRobotSpeechWavChunks,
  discardRobotSpeech,
  normalizeRobotSpeechVolume,
  scaleRobotSpeechVolume,
  stageRobotSpeech,
  wavToRobotPcm,
} from './robot-audio.js';
import { encodeKiolec, kiolecDurationMs } from './kiolec-codec.js';

function pcmWav(sampleRate: number, samples: number[]): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => data.writeInt16LE(sample, index * 2));
  const wav = Buffer.alloc(44 + data.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(data.length, 40);
  data.copy(wav, 44);
  return wav;
}

test('Kokoro WAV is converted once to one 20 ms robot PCM frame', () => {
  const source = Array.from({ length: 480 }, (_, index) => index - 240);
  const pcm = wavToRobotPcm(pcmWav(24_000, source));
  assert.equal(pcm.length, 640);
  const combined = combineRobotSpeechWavChunks([pcmWav(24_000, source)]);
  assert.equal(combined.pcm.length, 640);
  assert.equal(combined.durationMs, 20);
});

test('robot speech volume normalizes the source peak to the configured percentage', () => {
  const source = Buffer.alloc(8);
  source.writeInt16LE(1_000, 0);
  source.writeInt16LE(-2_000, 2);
  source.writeInt16LE(500, 4);
  source.writeInt16LE(0, 6);

  const normalized = normalizeRobotSpeechVolume(source, 90);
  const peak = Math.max(
    ...Array.from(
      { length: normalized.length / 2 },
      (_, index) => Math.abs(normalized.readInt16LE(index * 2)),
    ),
  );
  assert.equal(peak, Math.round(32_767 * 0.9));
  assert.throws(() => normalizeRobotSpeechVolume(source, 0), /between 1 and 100/);
  assert.throws(() => normalizeRobotSpeechVolume(source, 101), /between 1 and 100/);
});

test('robot speech spool is permission-restricted and claim-once', () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-speech-'));
  const previous = process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
  process.env.MH_ENVIRONMENT_SPEECH_SPOOL = spool;
  try {
    const staged = stageRobotSpeech({
      pcm: Buffer.alloc(640),
      durationMs: 20,
    });
    const file = path.join(spool, `${staged.id}.pcm`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(claimRobotSpeech(staged.id)?.pcm, Buffer.alloc(640));
    assert.equal(claimRobotSpeech(staged.id), null);
  } finally {
    if (previous === undefined) delete process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
    else process.env.MH_ENVIRONMENT_SPEECH_SPOOL = previous;
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('scaleRobotSpeechVolume applies fixed linear gain without boosting quiet chunks', () => {
  const quiet = Buffer.alloc(4);
  quiet.writeInt16LE(1_000, 0);
  quiet.writeInt16LE(-2_000, 2);

  const loud = Buffer.alloc(4);
  loud.writeInt16LE(10_000, 0);
  loud.writeInt16LE(-20_000, 2);

  const scaledQuiet = scaleRobotSpeechVolume(quiet, 50);
  const scaledLoud = scaleRobotSpeechVolume(loud, 50);
  assert.equal(scaledQuiet.readInt16LE(0), 500);
  assert.equal(scaledQuiet.readInt16LE(2), -1_000);
  assert.equal(scaledLoud.readInt16LE(0), 5_000);
  assert.equal(scaledLoud.readInt16LE(2), -10_000);
  assert.deepEqual(scaleRobotSpeechVolume(quiet, 100), quiet);
  assert.throws(() => scaleRobotSpeechVolume(quiet, 0), /between 1 and 100/);
  assert.throws(() => scaleRobotSpeechVolume(quiet, 101), /between 1 and 100/);
});

test('robot speech spool cleanup removes expired .pcm.tmp debris and tolerates missing entries', () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-speech-tmp-'));
  const previous = process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
  process.env.MH_ENVIRONMENT_SPEECH_SPOOL = spool;
  try {
    const staleTmp = path.join(spool, 'speech-dead.pcm.tmp-123-abc');
    fs.writeFileSync(staleTmp, Buffer.alloc(640), { mode: 0o600 });
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(staleTmp, old, old);

    const staged = stageRobotSpeech({ pcm: Buffer.alloc(640, 2), durationMs: 20 });
    assert.equal(fs.existsSync(staleTmp), false, 'expired temp staging files must be cleaned up');
    assert.ok(claimRobotSpeech(staged.id));
  } finally {
    if (previous === undefined) delete process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
    else process.env.MH_ENVIRONMENT_SPEECH_SPOOL = previous;
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('kiolec_v2 robot speech staging writes zero files to disk spool and supports claim-once and inline claims', () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-speech-klc2-'));
  const previous = process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
  process.env.MH_ENVIRONMENT_SPEECH_SPOOL = spool;
  try {
    const packet = encodeKiolec('Compact melodic packet!');
    const durationMs = kiolecDurationMs(packet);
    const staged = stageRobotSpeech({
      format: 'kiolec_v2',
      kiolec: packet,
      durationMs,
    });
    assert.match(staged.id, /^speech-[a-zA-Z0-9-]{1,96}$/);
    assert.equal(staged.format, 'kiolec_v2');
    assert.equal(fs.readdirSync(spool).length, 0, 'kiolec_v2 must write zero .klc or .pcm files to disk spool');

    // Stateless inline klc2:<base64> claim
    const inlineClaimed = claimRobotSpeech(`klc2:${staged.kiolecBase64}`);
    assert.equal(inlineClaimed?.format, 'kiolec_v2');
    assert.deepEqual(inlineClaimed?.kiolec, packet);
    assert.equal(inlineClaimed?.durationMs, durationMs);

    // Same-process claim-once by artifact ID
    const claimed = claimRobotSpeech(staged.id);
    assert.equal(claimed?.format, 'kiolec_v2');
    assert.deepEqual(claimed?.kiolec, packet);
    assert.equal(claimRobotSpeech(staged.id), null);

    // Cross-process metadata claim with inlineKiolecBase64
    const crossClaim = claimRobotSpeech(staged.id, staged.kiolecBase64);
    assert.equal(crossClaim?.format, 'kiolec_v2');
    assert.deepEqual(crossClaim?.kiolec, packet);

    // Discard removes staged entry without touching disk
    const discarded = stageRobotSpeech({ format: 'kiolec_v2', kiolec: packet, durationMs });
    discardRobotSpeech(discarded.id);
    assert.equal(claimRobotSpeech(discarded.id), null);
    assert.equal(fs.readdirSync(spool).length, 0);

    // Duration mismatch fails closed
    assert.throws(
      () => stageRobotSpeech({ format: 'kiolec_v2', kiolec: packet, durationMs: durationMs + 20 }),
      /duration mismatch/i,
    );
  } finally {
    if (previous === undefined) delete process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
    else process.env.MH_ENVIRONMENT_SPEECH_SPOOL = previous;
    fs.rmSync(spool, { recursive: true, force: true });
  }
});
