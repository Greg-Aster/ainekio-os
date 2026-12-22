import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeRobotSpeechMessage, ROBOT_SPEECH_MAGIC } from './speech-transport.js';

test('robot speech bridge packet carries one complete PCM artifact', () => {
  const pcm = Buffer.alloc(640, 7);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-1',
    durationMs: 20,
    artifact: { id: 'speech-1', pcm, durationMs: 20 },
  });
  assert.deepEqual(packet.subarray(0, 8), ROBOT_SPEECH_MAGIC);
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.type, 'audio.speech');
  assert.equal(metadata.actionId, 'action-1');
  assert.equal(metadata.frameBytes, 640);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech transport preserves a multi-minute reply without clipping', () => {
  const durationMs = 180_000;
  const pcm = Buffer.alloc(durationMs * 32, 7);
  const packet = encodeRobotSpeechMessage({ sessionId: 'robot', actionId: 'long-reply', durationMs,
    artifact: { id: 'speech-long', durationMs, pcm } });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.durationMs, durationMs);
  assert.equal(metadata.pcmBytes, pcm.length);
  assert.equal(metadata.text, undefined);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech packet includes optional spoken text for room chat echo', () => {
  const pcm = Buffer.alloc(640, 3);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-chat',
    durationMs: 20,
    artifact: { id: 'speech-chat', pcm, durationMs: 20 },
    text: '  Hello from the observatory!  ',
  });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.text, 'Hello from the observatory!');
});

test('robot speech metadata trims multi-byte CJK, emoji, and escaped quotes within the 4096-byte UTF-8 envelope without splitting surrogates', () => {
  const pcm = Buffer.alloc(640, 5);
  const complexText = '你好🤖"quote"\\slash '.repeat(400);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-unicode',
    durationMs: 20,
    artifact: { id: 'speech-unicode', pcm, durationMs: 20 },
    text: complexText,
  });
  const metadataBytes = packet.readUInt32LE(8);
  assert.ok(metadataBytes <= 4096, `expected <= 4096 UTF-8 bytes, got ${metadataBytes}`);
  const rawMeta = packet.toString('utf8', 12, 12 + metadataBytes);
  const metadata = JSON.parse(rawMeta) as { text?: string };
  assert.equal(typeof metadata.text, 'string');
  assert.ok(metadata.text!.length > 0);
  assert.equal(complexText.startsWith(metadata.text!), true);
  // Ensure no lone UTF-16 surrogates remain after code-point trimming
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(metadata.text!), false);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech transport rejects oversized base metadata', () => {
  const pcm = Buffer.alloc(640, 1);
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 's'.repeat(4200),
      actionId: 'action-oversized',
      durationMs: 20,
      artifact: { id: 'speech-oversized', pcm, durationMs: 20 },
    }),
    /exceeds its size limit/,
  );
});

test('robot speech packet encodes coarticulation utteranceId, beatIndex, and chunk envelope fields', () => {
  const pcm = Buffer.alloc(640, 9);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-coart-1',
    durationMs: 20,
    artifact: { id: 'speech-coart-1', pcm, durationMs: 20 },
    text: 'Move along!',
    utteranceId: 'exec-123:step:1:beat:1',
    executionId: 'exec-123',
    beatIndex: 1,
    chunkIndex: 0,
    chunkCount: 2,
  });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.utteranceId, 'exec-123:step:1:beat:1');
  assert.equal(metadata.executionId, 'exec-123');
  assert.equal(metadata.beatIndex, 1);
  assert.equal(metadata.chunkIndex, 0);
  assert.equal(metadata.chunkCount, 2);
  assert.equal(metadata.text, 'Move along!');
});
